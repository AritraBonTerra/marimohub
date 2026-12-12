import { z } from 'zod';
import { mapWithConcurrency } from '../../concurrency';
import { BUCKET_SCAN_CONCURRENCY } from '../../constants';
import { Millis } from '../../duration';
import { logOperationalError } from '../../operationalLog';
import { isTerminal } from './sessionState';
import { ResourceExhaustedError, UnavailableError } from '../../errors';
import { NotebookId, ProjectId, SessionId } from '../../ids';
import { paths } from '../../paths';
import type { Bucket } from '../../ports/bucket';
import { readStored, SessionSchema } from '../../schema';
import { withCasRetry } from '../catalog/cas';
import { AppPoolStore, PUBLIC_APP_POOL_NAMESPACES } from './AppPoolStore';
import { appPresenceExpiresAt, isEligibleAppMember } from './AppPoolRouter';
import type { AppPool, AppPoolMember } from './AppPoolRouter';

const LeaseSchema = z.object({
	session_id: z.string().refine(SessionId.is),
	project_id: z.string().refine(ProjectId.is),
	notebook_id: z.string().refine(NotebookId.is),
	integrations: z.boolean(),
	expires_at: z.number(),
	owner: z.string().optional(),
	clients: z.array(z.string()),
});

export const PublicAdmissionsSchema = z.object({
	schema_version: z.literal(1),
	leases: z.array(LeaseSchema),
	starts: z.array(z.object({ client: z.string(), at: z.number() })),
});

type Admissions = z.infer<typeof PublicAdmissionsSchema>;
type Lease = z.infer<typeof LeaseSchema>;
type Target = Pick<Lease, 'project_id' | 'notebook_id' | 'session_id'>;
export interface PublicAdmissionLimits {
	poolPolicy?: { admissionWindowMs?: number };
	maxLifetimeMs: number;
	maxConcurrentSessions: number;
	maxSessionsPerClient: number;
	maxSessionsPerClientPerNotebook: number;
	coldStartsPerClientPerMinute: number;
}

const key = paths.publicAppAdmissions;
/** Lets the hub retire a public sandbox before the provider stops it. */
export const PUBLIC_SANDBOX_GRACE_MS = Millis.minutes(2);

type Mutation = {
	update: (record: Admissions, now: number) => Promise<void>;
	inventory?: { maxLifetimeMs: number; target?: Target };
};
type Pending = Mutation & { resolve: () => void; reject: (error: unknown) => void };
const queues = new WeakMap<Bucket, Pending[]>();

export class PublicAdmissionStore {
	constructor(
		private readonly bucket: Bucket,
		private readonly now: () => number = Date.now,
	) {}

	private async reconcile(
		record: Admissions,
		now: number,
		lifetime: number,
		sweep: boolean,
		targets?: Target[],
	) {
		const members = new Map<SessionId, { member: AppPoolMember; pool: AppPool }>();
		const leases = new Map(record.leases.map((lease) => [lease.session_id, lease]));
		for (const namespace of PUBLIC_APP_POOL_NAMESPACES) {
			const store = new AppPoolStore(this.bucket, undefined, namespace);
			const read = store.reader();
			const { entries, incomplete } = targets
				? {
						entries: await Promise.all(
							targets.map(async ({ project_id, notebook_id }) => ({
								project_id,
								notebook_id,
								pool: await read(project_id, notebook_id).catch((error: unknown) => {
									logOperationalError(
										'public_pool_inventory_incomplete',
										{ operation: 'public_app_pool.adopt', namespace, project_id, notebook_id },
										error,
									);
									return null;
								}),
							})),
						),
						incomplete: false,
					}
				: await store.inspectAll();
			if (incomplete)
				logOperationalError(
					'public_pool_inventory_incomplete',
					{ operation: 'public_app_pool.adopt', namespace },
					new Error('Skipped unreadable public pools'),
				);
			for (const { project_id, notebook_id, pool } of entries) {
				if (!pool) continue;
				for (const member of pool.members) {
					members.set(member.session_id, { member, pool });
					if (!leases.has(member.session_id))
						leases.set(member.session_id, {
							project_id,
							notebook_id,
							session_id: member.session_id,
							integrations: namespace === 'public-integrations',
							clients: [],
							expires_at:
								Math.max(now, member.operation_expires_at) + lifetime + PUBLIC_SANDBOX_GRACE_MS,
						});
				}
			}
		}
		const existing = new Set(record.leases.map((lease) => lease.session_id));
		const live = await mapWithConcurrency(
			[...leases.values()],
			BUCKET_SCAN_CONCURRENCY,
			async (lease) => {
				const id = lease.session_id;
				if (!sweep && existing.has(id)) return lease;
				const { member, pool } = members.get(id) ?? {};
				const path = paths.session(lease.project_id, id);
				const object = await this.bucket.get(path);
				if (!object) {
					// Capacity is claimed before the starter publishes its session. Never adopt a peer's
					// pending reservation as an unowned lease, which would bypass its client checks.
					if (member?.state === 'starting' && member.operation_expires_at > now && existing.has(id))
						return lease;
					return null;
				}
				const session = await readStored(SessionSchema, object, path);
				if (isTerminal(session.status) && (!session.sandbox_id || session.sandbox_reclaimed_at))
					return null;
				if (sweep && pool) this.keepActiveClients(lease, now, pool);
				return lease;
			},
		);
		record.leases = live.filter((lease) => lease !== null);
	}

	private mutate(update: Mutation['update'], inventory?: Mutation['inventory']) {
		const result = Promise.withResolvers<void>();
		const entry = { update, inventory, resolve: result.resolve, reject: result.reject };
		const queue = queues.get(this.bucket);
		if (queue) queue.push(entry);
		else {
			const pending = [entry];
			queues.set(this.bucket, pending);
			void this.flush(pending);
		}
		return result.promise;
	}

	private async flush(queue: Pending[]) {
		await Promise.resolve();
		while (queue.length > 0) {
			const batch = queue.splice(0);
			try {
				const outcomes = await withCasRetry(
					this.bucket,
					async (cas) => {
						const object = await this.bucket.get(key);
						let record: Admissions = object
							? await readStored(PublicAdmissionsSchema, object, key)
							: { schema_version: 1, leases: [], starts: [] };
						const before = JSON.stringify(record);
						const now = this.now();
						record.leases = record.leases.filter((lease) => lease.expires_at > now);
						record.starts = record.starts.filter((start) => start.at > now - 60_000);
						const inventories = batch.flatMap(({ inventory }) => {
							if (!inventory) return [];
							const { target } = inventory;
							if (target && record.leases.some((lease) => lease.session_id === target.session_id))
								return [];
							return [inventory];
						});
						const sweep = inventories.some(({ target }) => !target);
						if (inventories.length > 0) {
							// After bootstrap, requests adopt rollback members only in the affected notebooks.
							const targets =
								object && !sweep ? inventories.flatMap(({ target }) => target ?? []) : undefined;
							await this.reconcile(record, now, inventories[0].maxLifetimeMs, sweep, targets);
						}
						const outcomes: (() => void)[] = [];
						for (const item of batch) {
							try {
								// Failed client checks must not commit partial pruning alongside another request.
								const next = structuredClone(record);
								await item.update(next, now);
								record = next;
								outcomes.push(item.resolve);
							} catch (error) {
								outcomes.push(() => item.reject(error));
							}
						}
						const data = JSON.stringify(record);
						if (data !== before || (!object && inventories.length > 0 && !sweep))
							await cas.put(
								key,
								data,
								object ? { onlyIfEtagMatches: object.etag } : { onlyIfNotExists: true },
							);
						return outcomes;
					},
					{
						retries: 12,
						onExhausted(cause) {
							throw new UnavailableError('Public admission is busy. Retry shortly.', { cause });
						},
					},
				);
				for (const settle of outcomes) settle();
			} catch (error) {
				for (const item of batch) item.reject(error);
			}
		}
		queues.delete(this.bucket);
	}

	private keepActiveClients(lease: Lease, now: number, pool: AppPool | null) {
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
		await this.mutate(
			async (record, now) => {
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
			},
			{ maxLifetimeMs: limits.maxLifetimeMs, target: input },
		);
	}

	async join(target: Target, client: string, limits: PublicAdmissionLimits) {
		await this.mutate(
			async (record, now) => {
				const lease = record.leases.find((item) => item.session_id === target.session_id);
				if (!lease) throw new UnavailableError('Public session is no longer available');
				if (lease.owner === client) return;
				if (lease.clients.includes(client)) return;
				await this.checkClient(record, lease, client, limits, now);
				lease.clients.push(client);
			},
			{ maxLifetimeMs: limits.maxLifetimeMs, target },
		);
	}

	private async checkClient(
		record: Admissions,
		input: Pick<Lease, 'project_id' | 'notebook_id'>,
		client: string,
		limits: PublicAdmissionLimits,
		now: number,
	) {
		const held = record.leases.filter(
			(lease) => lease.owner === client || lease.clients.includes(client),
		);
		const sameNotebook = (lease: Lease) =>
			lease.project_id === input.project_id && lease.notebook_id === input.notebook_id;
		if (
			held.length < limits.maxSessionsPerClient &&
			held.filter(sameNotebook).length < limits.maxSessionsPerClientPerNotebook
		)
			return;

		const plain = new AppPoolStore(this.bucket, undefined, 'public').reader();
		const integrations = new AppPoolStore(this.bucket, undefined, 'public-integrations').reader();
		const window = limits.poolPolicy?.admissionWindowMs;
		let total = 0;
		let notebook = 0;
		for (const lease of held) {
			const local = sameNotebook(lease);
			const read = lease.integrations ? integrations : plain;
			const pool =
				local || lease.owner !== client ? await read(lease.project_id, lease.notebook_id) : null;
			if (lease.owner !== client) {
				this.keepActiveClients(lease, now, pool);
				if (!lease.clients.includes(client)) continue;
			}
			// The starter still pays for aging sandboxes across the deployment until teardown.
			total++;
			// New visits cannot join the legacy integrations pool.
			if (!local || lease.integrations) continue;
			const member = pool?.members.find((m) => m.session_id === lease.session_id);
			if (member && !isEligibleAppMember(member, pool?.latest_version_id, now, window)) continue;
			notebook++;
		}
		if (total >= limits.maxSessionsPerClient || notebook >= limits.maxSessionsPerClientPerNotebook)
			throw new ResourceExhaustedError('Public client capacity reached');
	}

	release(sessionId: SessionId) {
		return this.mutate(async (record) => {
			record.leases = record.leases.filter((lease) => lease.session_id !== sessionId);
		});
	}

	reap(maxLifetimeMs: number) {
		return this.mutate(async () => {}, { maxLifetimeMs });
	}
}
