import { z } from 'zod';
import { SingleFlight } from '../../cache';
import { ResourceExhaustedError, UnavailableError } from '../../errors';
import { NotebookId, ProjectId, SessionId } from '../../ids';
import { paths } from '../../paths';
import type { Bucket } from '../../ports/bucket';
import { readStored } from '../../schema';
import { withCasRetry } from '../catalog/cas';
import { AppPoolStore, PUBLIC_APP_POOL_NAMESPACES } from './AppPoolStore';
import { appPresenceExpiresAt } from './AppPoolRouter';

const LeaseSchema = z.object({
	session_id: z.string().refine(SessionId.is),
	project_id: z.string().refine(ProjectId.is),
	notebook_id: z.string().refine(NotebookId.is),
	integrations: z.boolean(),
	expires_at: z.number(),
	owner: z.string().optional(),
	clients: z.array(z.string()),
	last_join: z.string().optional(),
});

export const PublicAdmissionsSchema = z.object({
	schema_version: z.literal(1),
	leases: z.array(LeaseSchema),
	starts: z.array(z.object({ client: z.string(), at: z.number() })),
});

type Admissions = z.infer<typeof PublicAdmissionsSchema>;
type Lease = z.infer<typeof LeaseSchema>;
export interface PublicAdmissionLimits {
	maxConcurrentSessions: number;
	maxSessionsPerClient: number;
	maxSessionsPerClientPerNotebook: number;
	coldStartsPerClientPerMinute: number;
}

const key = paths.publicAppAdmissions;
const initializing = new SingleFlight<Bucket, void>();

export class PublicAdmissionStore {
	constructor(
		private readonly bucket: Bucket,
		private readonly now: () => number = Date.now,
	) {}

	// Before the first new pool reservation, account for sandboxes from the previous writer.
	initialize(maxLifetimeMs: number) {
		return initializing.run(this.bucket, () => this.adoptPools(maxLifetimeMs));
	}

	private async adoptPools(maxLifetimeMs: number) {
		await withCasRetry(this.bucket, async (cas) => {
			if (await this.bucket.get(key)) return;
			const leases: Lease[] = [];
			for (const namespace of PUBLIC_APP_POOL_NAMESPACES) {
				const { entries, incomplete } = await new AppPoolStore(
					this.bucket,
					undefined,
					namespace,
				).inspectAll();
				if (incomplete) throw new UnavailableError('Public app pool inventory incomplete');
				for (const { project_id, notebook_id, pool } of entries) {
					for (const member of pool?.members ?? []) {
						leases.push({
							project_id,
							notebook_id,
							session_id: member.session_id,
							integrations: namespace === 'public-integrations',
							clients: [],
							expires_at: Math.max(this.now(), member.operation_expires_at) + maxLifetimeMs,
						});
					}
				}
			}
			await cas.put(key, JSON.stringify({ schema_version: 1, leases, starts: [] }), {
				onlyIfNotExists: true,
			});
		});
	}

	private async mutate(update?: (record: Admissions, now: number) => Promise<void>) {
		await withCasRetry(
			this.bucket,
			async (cas) => {
				const object = await this.bucket.get(key);
				if (!object && !update) return;
				const record: Admissions = object
					? await readStored(PublicAdmissionsSchema, object, key)
					: { schema_version: 1, leases: [], starts: [] };
				const before = JSON.stringify(record);
				const now = this.now();
				record.leases = record.leases.filter((lease) => lease.expires_at > now);
				record.starts = record.starts.filter((start) => start.at > now - 60_000);
				await update?.(record, now);
				const data = JSON.stringify(record);
				if (data !== before)
					await cas.put(
						key,
						data,
						object ? { onlyIfEtagMatches: object.etag } : { onlyIfNotExists: true },
					);
			},
			{ retries: 12 },
		);
	}

	// Keep the cold starter charged until teardown. Other clients count only while visiting.
	private async pruneClients(lease: Lease, now: number) {
		if (lease.clients.length === 0) return;
		const store = new AppPoolStore(
			this.bucket,
			undefined,
			lease.integrations ? 'public-integrations' : 'public',
		);
		const pool = await store.read(lease.project_id, lease.notebook_id);
		const active = new Set(
			pool?.assignments
				.filter((a) => a.session_id === lease.session_id && appPresenceExpiresAt(a) > now)
				.map((a) => a.client_hash),
		);
		lease.clients = lease.clients.filter((client) => active.has(client));
	}

	async reserve(
		input: Omit<Lease, 'owner' | 'clients'>,
		client: string,
		limits: PublicAdmissionLimits,
	) {
		await this.mutate(async (record, now) => {
			if (record.leases.some((lease) => lease.session_id === input.session_id)) return;
			if (
				input.expires_at <= now ||
				record.leases.length >= limits.maxConcurrentSessions ||
				record.starts.filter((start) => start.client === client).length >=
					limits.coldStartsPerClientPerMinute
			)
				throw new ResourceExhaustedError('Public app capacity reached');
			await this.checkClient(record, input, client, limits, now);
			record.leases.push({ ...input, owner: client, clients: [] });
			record.starts.push({ client, at: now });
		});
	}

	async join(sessionId: SessionId, client: string, limits: PublicAdmissionLimits) {
		await this.mutate(async (record, now) => {
			const lease = record.leases.find((item) => item.session_id === sessionId);
			if (!lease) throw new UnavailableError('Public session is no longer available');
			if (lease.owner === client) return;
			// Fence concurrent pruning based on a pool read before this assignment existed.
			lease.last_join = crypto.randomUUID();
			if (lease.clients.includes(client)) return;
			await this.checkClient(record, lease, client, limits, now);
			await this.pruneClients(lease, now);
			lease.clients.push(client);
		});
	}

	private async checkClient(
		record: Admissions,
		input: Pick<Lease, 'project_id' | 'notebook_id'>,
		client: string,
		limits: PublicAdmissionLimits,
		now: number,
	) {
		const held = () =>
			record.leases.filter((lease) => lease.owner === client || lease.clients.includes(client));
		const full = () =>
			held().length >= limits.maxSessionsPerClient ||
			held().filter(
				(lease) => lease.project_id === input.project_id && lease.notebook_id === input.notebook_id,
			).length >= limits.maxSessionsPerClientPerNotebook;
		if (!full()) return;
		for (const lease of held()) if (lease.owner !== client) await this.pruneClients(lease, now);
		if (full()) throw new ResourceExhaustedError('Public client capacity reached');
	}

	release(sessionId: SessionId) {
		return this.mutate(async (record) => {
			record.leases = record.leases.filter((lease) => lease.session_id !== sessionId);
		});
	}

	reap() {
		return this.mutate();
	}
}
