import { describe, it, expect, vi } from 'vitest';
import { MemoryBucket } from '../../testing/MemoryBucket';
import { AppPoolStore } from './AppPoolStore';
import {
	createSandboxId,
	createVersionId,
	UserId,
	createSessionId,
	createNotebookId,
	createProjectId,
} from '../../ids';
import { paths } from '../../paths';
import { ResourceExhaustedError, PreconditionFailedError, UnavailableError } from '../../errors';
import { PublicAdmissionStore, PublicAdmissionsSchema } from './PublicAdmissionStore';

const limits = {
	maxLifetimeMs: 1_800_000,
	maxConcurrentSessions: 10,
	maxSessionsPerClient: 4,
	maxSessionsPerClientPerNotebook: 2,
	coldStartsPerClientPerMinute: 4,
};
const lease = () => ({
	session_id: createSessionId(),
	notebook_id: createNotebookId(),
	project_id: createProjectId(),
	integrations: false,
	expires_at: 1_800_000,
});
async function read(bucket: MemoryBucket) {
	return PublicAdmissionsSchema.parse(
		JSON.parse(await (await bucket.get(paths.publicAppAdmissions))!.text()),
	);
}
describe('PublicAdmissionStore', () => {
	it('admits exactly the deployment cap across racing replicas and counts the final five minutes', async () => {
		const bucket = new MemoryBucket();
		let now = 0;
		const store = () => new PublicAdmissionStore(new Proxy(bucket, {}), () => now);
		const results = await Promise.allSettled(
			Array.from({ length: 16 }, (_, i) => store().reserve(lease(), String(i), limits)),
		);
		expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(10);
		expect((await read(bucket)).leases).toHaveLength(10);
		now = 1_799_999;
		await expect(
			store().reserve({ ...lease(), expires_at: 3_600_000 }, 'another', limits),
		).rejects.toThrow(ResourceExhaustedError);
		now++;
		await store().reap(limits.maxLifetimeMs);
		expect(await read(bucket)).toMatchObject({ leases: [], starts: [] });
	});
	it('keeps a rolling cold-start budget across idempotent releases and repeated joins', async () => {
		const bucket = new MemoryBucket();
		let now = 0;
		const store = new PublicAdmissionStore(bucket, () => now);
		const first = lease();
		const policy = { ...limits, coldStartsPerClientPerMinute: 1 };
		await store.reserve(first, 'a', policy);
		await store.reserve(first, 'a', policy);
		for (let i = 0; i < 50; i++) await store.join(first, 'a', policy);
		expect((await read(bucket)).starts).toHaveLength(1);
		await store.release(first.session_id);
		await store.release(first.session_id);
		await expect(store.reserve(lease(), 'a', policy)).rejects.toThrow(ResourceExhaustedError);
		await store.reserve(lease(), 'b', policy);
		now = 60_000;
		await store.reserve(lease(), 'a', policy);
	});
	it('counts unjoinable legacy members only against the global client cap', async () => {
		const store = new PublicAdmissionStore(new MemoryBucket(), () => 0);
		const first = lease();
		const policy = { ...limits, maxSessionsPerClientPerNotebook: 1, maxSessionsPerClient: 2 };
		await store.reserve({ ...first, integrations: true }, 'a', policy);
		await store.reserve({ ...first, session_id: createSessionId() }, 'a', policy);
		await expect(store.reserve(lease(), 'a', policy)).rejects.toThrow(ResourceExhaustedError);
	});
	it('shares notebook capacity across both namespaces and limits distinct client sessions', async () => {
		const store = new PublicAdmissionStore(new MemoryBucket(), () => 0);
		const first = lease();
		const policy = { ...limits, maxSessionsPerClientPerNotebook: 1, maxSessionsPerClient: 2 };
		await store.reserve(first, 'a', policy);
		await expect(
			store.reserve({ ...first, session_id: createSessionId(), integrations: true }, 'a', policy),
		).rejects.toThrow(ResourceExhaustedError);
		await store.reserve(lease(), 'a', policy);
		const other = lease();
		await store.reserve(other, 'b', policy);
		await expect(store.join(other, 'a', policy)).rejects.toThrow(ResourceExhaustedError);
		await expect(store.reserve(lease(), 'a', policy)).rejects.toThrow(ResourceExhaustedError);
	});

	it.each([
		['aged', { state: 'ready', created_at: 0 }, 3],
		['draining', { state: 'draining' }, 4],
		['retiring', { state: 'retiring' }, 4],
		['expired start', { state: 'starting', operation_expires_at: 0 }, 4],
		['old version start', { state: 'starting', source_version_id: createVersionId() }, 4],
	] as const)(
		'permits replacements up to the client limit for two replicas (%s)',
		async (_, overrides, maxSessionsPerClient) => {
			const bucket = new MemoryBucket();
			const now = 1_500_000;
			const store = new PublicAdmissionStore(bucket, () => now);
			const policy = {
				...limits,
				maxSessionsPerClient,
				poolPolicy: { admissionWindowMs: now },
			};
			const first = lease();
			const reserve = () =>
				store.reserve({ ...first, session_id: createSessionId() }, 'nat', policy);
			await store.reserve(first, 'nat', policy);
			await reserve();
			const { leases } = await read(bucket);
			const version = createVersionId();
			const pools = new AppPoolStore(bucket, undefined, 'public');
			await pools.mutate(first.project_id, first.notebook_id, (pool) => {
				pool.latest_version_id = version;
				pool.members = leases.map(({ session_id }) => ({
					session_id,
					sandbox_id: createSandboxId(),
					user_id: UserId.parse('starter'),
					source_version_id: version,
					created_at: now,
					operation_token: 'start',
					operation_expires_at: now + 60_000,
					...overrides,
				}));
				return { pool, value: undefined };
			});
			await reserve();
			if (maxSessionsPerClient === 3)
				await expect(reserve()).rejects.toThrow(ResourceExhaustedError);
			else await reserve();
		},
	);

	it('isolates a corrupt integrations pool from plain admissions in the same batch', async () => {
		const bucket = new MemoryBucket();
		const store = new PublicAdmissionStore(bucket, () => 0);
		await store.reserve(lease(), 'bootstrap', limits);
		const plain = lease();
		const other = lease();
		await bucket.put(paths.publicAppPool(plain.project_id, plain.notebook_id, 'integrations'), '{');
		await Promise.all([store.reserve(plain, 'a', limits), store.reserve(other, 'b', limits)]);
		expect((await read(bucket)).leases.map((l) => l.session_id)).toEqual(
			expect.arrayContaining([plain.session_id, other.session_id]),
		);
	});

	it('batches 32 remote joins across request stores and skips unchanged joins', async () => {
		const bucket = new MemoryBucket();
		const store = () => new PublicAdmissionStore(bucket, () => 0);
		const first = lease();
		await store().reserve(first, 'starter', limits);
		const get = bucket.get.bind(bucket);
		const put = bucket.put.bind(bucket);
		vi.spyOn(bucket, 'get').mockImplementation(async (...args) => {
			await new Promise((resolve) => setTimeout(resolve, 50));
			return get(...args);
		});
		const writes = vi.spyOn(bucket, 'put').mockImplementation(async (...args) => {
			await new Promise((resolve) => setTimeout(resolve, 100));
			return put(...args);
		});
		const viewers = Array.from({ length: 32 }, (_, i) => String(i));
		const join = () => Promise.all(viewers.map((client) => store().join(first, client, limits)));
		await join();
		expect((await read(bucket)).leases[0].clients).toEqual(viewers);
		await join();
		expect(writes).toHaveBeenCalledOnce();
	});
	it('reports exhausted conditional writes as retryable', async () => {
		const bucket = new MemoryBucket();
		vi.spyOn(bucket, 'put').mockRejectedValue(new PreconditionFailedError());
		vi.useFakeTimers();
		try {
			const failure = expect(
				new PublicAdmissionStore(bucket, () => 0).reserve(lease(), 'starter', limits),
			).rejects.toThrow(UnavailableError);
			await vi.runAllTimersAsync();
			await failure;
		} finally {
			vi.useRealTimers();
		}
	});
});
