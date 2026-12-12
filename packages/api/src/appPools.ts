import { BoundedLruMap, weakMemo } from '@marimo-hub/core/cache';
import {
	AppPoolService,
	AppPoolStore,
	PublicAdmissionStore,
	BUCKET_SCAN_CONCURRENCY,
	DEFAULT_APP_POOL_POLICY,
	mapWithConcurrency,
	routeAppRetirement,
	logOperationalError,
	kernelActiveConnections,
	localKernelBasePath,
	NotebookId,
	NotebookMetaSchema,
	PreviewRuntimeMetaSchema,
	StoredObjectError,
	readStored,
	paths,
	NotFoundError,
	ProjectId,
	RECLAIM_PROVISION_GRACE_MS,
	SessionRetirer,
	sessionAudience,
	sessionSandbox,
	sessionMode,
} from '@marimo-hub/core';
import type { AppPoolNamespace, Bucket, Metrics, Session } from '@marimo-hub/core';
import type { ApiDeps } from './context';
import { previewAppPoolPolicy } from './previewPolicy';

// Each complete pass replaces the etags, so pools that stopped being inert drop out.
const inertPools = weakMemo((_bucket: Bucket) => ({
	etags: new BoundedLruMap<string, string>(10_000),
}));

const inertPublicPools = weakMemo((_bucket: Bucket) => ({
	etags: new BoundedLruMap<string, string>(10_000),
}));

function missingOnly(error: unknown) {
	if (error instanceof NotFoundError) return null;
	throw error;
}

export async function sweepAppPools(
	deps: Pick<
		ApiDeps,
		'bucket' | 'services' | 'compute' | 'policy' | 'metrics' | 'backgroundWork' | 'publicApps'
	> & {
		sandbox: Pick<ApiDeps['sandbox'], 'persistWorkspace' | 'workdir' | 'sessionLifetime'>;
	},
): Promise<void> {
	const { sessions } = deps.services;
	const inert = inertPools(deps.bucket);
	const cached = inert.etags;
	const next = new BoundedLruMap<string, string>(10_000);
	const projectSessions = new Map<ProjectId, ReturnType<typeof sessions.listActiveByProject>>();
	const readSessions = (pid: ProjectId) => {
		let pending = projectSessions.get(pid);
		if (!pending) {
			pending = sessions
				.listActiveByProject(pid)
				.then((rows) => rows.filter((session) => sessionMode(session) === 'app'));
			projectSessions.set(pid, pending);
		}
		return pending;
	};
	const sweepSessions = new Proxy(sessions, {
		get(target, property): unknown {
			if (property === 'listActiveByProject') return readSessions;
			const value: unknown = Reflect.get(target, property);
			return typeof value === 'function' ? value.bind(target) : value;
		},
	});
	const store = new AppPoolStore(deps.bucket);
	const previewPolicy = previewAppPoolPolicy(deps.policy.appPool);
	let visits = 0;
	let complete = true;

	const retirer = new SessionRetirer({
		...deps,
		...deps.services,
		persistWorkspace: deps.sandbox.persistWorkspace,
		workdir: deps.sandbox.workdir,
	});
	let cursor: string | undefined;
	do {
		const page = await deps.bucket.list({ prefix: '_system/app-pools/', cursor });
		await mapWithConcurrency(page.objects, 8, async (object) => {
			const match = /^_system\/app-pools\/([^/]+)\/([^/]+)\.json$/.exec(object.key);
			if (!match || !ProjectId.is(match[1]) || !NotebookId.is(match[2])) return;
			const pid = match[1];
			const nid = match[2];
			try {
				if (object.etag && cached.get(object.key) === object.etag) {
					next.set(object.key, object.etag);
					return;
				}
				const known = await store.readWithEtag(pid, nid);
				const snapshot = known?.value;
				if (!snapshot) return;
				let poolVisits = snapshot.assignments.length;
				visits += poolVisits;
				if (
					snapshot.deleted_at !== undefined &&
					snapshot.members.length === 0 &&
					snapshot.assignments.length === 0
				) {
					next.set(object.key, known.etag);
					return;
				}
				if (
					snapshot.members.length === 0 &&
					snapshot.assignments.length === 0 &&
					!(await readSessions(pid)).some((session) => session.notebook_id === nid)
				)
					return;
				const notebook = paths.project(pid).notebook(nid);
				let metaKey = notebook.meta;
				let metaObject = await deps.bucket.get(metaKey);
				if (!metaObject) {
					metaKey = notebook.previewMeta;
					metaObject = await deps.bucket.get(metaKey);
				}
				const isRuntime = metaKey === notebook.previewMeta && !!metaObject;
				const meta = metaObject
					? await readStored(
							isRuntime ? PreviewRuntimeMetaSchema : NotebookMetaSchema,
							metaObject,
							metaKey,
						).catch((error: unknown) => {
							if (!(error instanceof StoredObjectError)) throw error;
							logOperationalError(
								'app_pool_metadata_unreadable',
								{ operation: 'app_pool.sweep', project_id: pid, notebook_id: nid },
								error,
							);
							return null;
						})
					: null;
				// A corrupt runtime must retain preview bounds and startup protection.
				const isPreview = isRuntime || !!meta?.preview;
				const policy = isPreview ? previewPolicy : (deps.policy.appPool ?? DEFAULT_APP_POOL_POLICY);
				const now = Date.now();
				const needsSync =
					snapshot.deleted_at !== undefined ||
					snapshot.members.length === 0 ||
					snapshot.members.some((member) => {
						return (
							(member.idle_since === undefined &&
								!snapshot.assignments.some(
									(assignment) => assignment.session_id === member.session_id,
								)) ||
							routeAppRetirement(snapshot, member, policy, now) !== 'retain'
						);
					}) ||
					snapshot.assignments.some(
						(assignment) =>
							assignment.visit_id === undefined ||
							assignment.visits.some((visit) => visit.expires_at <= now) ||
							(assignment.visits.length === 0 && (assignment.grace_until ?? 0) <= now),
					);
				if (!needsSync) {
					const active = await readSessions(pid);
					const changed = snapshot.members.some((member) => {
						const session = active.find((session) => session.session_id === member.session_id);
						return (
							!session ||
							session.status === 'terminating' ||
							(session.authorization_expires_at &&
								Date.parse(session.authorization_expires_at) <= now)
						);
					});
					if (!changed) return;
				}
				const metrics: Metrics = {
					increment: (name, value, tags) => deps.metrics?.increment(name, value, tags),
					histogram: (name, value, tags) => deps.metrics?.histogram?.(name, value, tags),
					gauge: (name, value, tags) => {
						if (name === 'app_pool.visits') {
							visits += value - poolVisits;
							poolVisits = value;
						} else deps.metrics?.gauge(name, value, tags);
					},
				};
				const pool = new AppPoolService(deps.bucket, sweepSessions, policy, metrics);
				await pool.reconcile(pid, nid, {
					probe: async (member) => {
						const session = await sessions
							.getSession(pid, member.session_id)
							.catch((error: unknown) => {
								if (error instanceof NotFoundError) return null;
								throw error;
							});
						if (!session) return 0;
						if (
							session.authorization_expires_at &&
							Date.parse(session.authorization_expires_at) <= Date.now()
						)
							return 0;
						const connections = await kernelActiveConnections(
							sessionSandbox(deps.compute, session, deps.metrics, 'app_pool'),
							localKernelBasePath(session),
						).catch((error: unknown) => {
							if (error instanceof NotFoundError) return null;
							throw error;
						});
						const idleTimeout = pool.policy.idleMs;
						return connections === null &&
							Date.now() - Date.parse(session.last_heartbeat) > idleTimeout
							? 0
							: connections;
					},
					retire: async (member, session) => {
						if (
							isPreview &&
							session?.status === 'starting' &&
							member.operation_expires_at > Date.now()
						)
							return false;
						if (!session) {
							const options = { owner: { projectId: pid, userId: member.user_id } };
							try {
								if (deps.compute.destroyExisting)
									await deps.compute.destroyExisting(member.sandbox_id, options);
								else if (deps.compute.connectExisting)
									await deps.compute.connectExisting(member.sandbox_id, options).destroy();
								else return false;
							} catch (error) {
								if (!(error instanceof NotFoundError)) throw error;
							}
							return true;
						}
						if (session.sandbox_reclaimed_at) return true;
						const result = await sessions.beginTerminating(pid, session.session_id);
						if (!result.transitioned && result.session.status === 'terminating') return false;
						if (result.session.sandbox_reclaimed_at) return true;
						await retirer.retire(result.session, { captureBeforeDestroy: false });
						return !!(await sessions.getSession(pid, session.session_id)).sandbox_reclaimed_at;
					},
				});
			} catch (error) {
				complete = false;
				logOperationalError(
					'app_pool_sweep_failed',
					{ operation: 'app_pool.sweep', project_id: pid, notebook_id: nid },
					error,
				);
			}
		});
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	if (complete) inert.etags = next;
	if (complete) deps.metrics?.gauge('app_pool.visits', visits);

	await sweepPublicAppPools(deps, readSessions, sweepSessions, retirer);
}

/**
 * Retire a public session and report whether its sandbox is confirmed stopped. Safe to repeat:
 * public sessions save nothing, so a second teardown only destroys again.
 */
export async function retirePublicSession(
	deps: Pick<ApiDeps, 'services' | 'bucket'>,
	retirer: SessionRetirer,
	{ project_id: pid, session_id: sid, started_at }: Session,
): Promise<boolean> {
	const { sessions } = deps.services;
	const admissions = new PublicAdmissionStore(deps.bucket);
	const { session } = await sessions.beginTerminating(pid, sid);
	if (session.sandbox_reclaimed_at) {
		if (session.status === 'terminating') await sessions.markTerminated(pid, sid);
		await admissions.release(sid);
		return true;
	}
	// A start that never reached running may still create its sandbox, so destroying it now
	// proves nothing. The start cannot finish, and removes the sandbox itself.
	if (
		session.status === 'terminating' &&
		!session.sandbox_url &&
		Date.now() - Date.parse(started_at) < RECLAIM_PROVISION_GRACE_MS
	) {
		return false;
	}
	await retirer.retire(session, { captureBeforeDestroy: false });
	const after = await sessions.getSession(pid, sid);
	if (after.sandbox_id && !after.sandbox_reclaimed_at) return false;
	await admissions.release(sid);
	return true;
}

/**
 * Close a public pool to members started under another access state, so no visit reaches them.
 * `reservations` also closes members whose start has not written its session yet.
 * Returns false when the notebook never had this pool, so it has no sandboxes in it either.
 */
export async function fenceSupersededPublicApps(
	deps: Pick<ApiDeps, 'bucket' | 'services' | 'metrics'>,
	namespace: AppPoolNamespace,
	pid: ProjectId,
	nid: NotebookId,
	readState: () => Promise<string | null>,
	{ reservations }: { reservations: boolean },
): Promise<boolean> {
	const store = new AppPoolStore(deps.bucket, deps.metrics, namespace);
	const pool = await store.read(pid, nid);
	if (!pool) return false;
	const open = pool.members.filter((member) => member.state !== 'retiring');
	if (open.length === 0) return true;
	const members = await mapWithConcurrency(open, BUCKET_SCAN_CONCURRENCY, async (member) => ({
		id: member.session_id,
		session: await deps.services.sessions
			.getSession(pid, member.session_id)
			.catch((error: unknown) => {
				if (error instanceof NotFoundError) return null;
				throw error;
			}),
	}));
	// Read after the sessions, so none is judged by access older than its own.
	const state = await readState();
	const superseded = new Set(
		members
			.filter(({ session }) =>
				session ? session.public_access_state !== state : reservations || state === null,
			)
			.map(({ id }) => id),
	);
	if (superseded.size > 0) await store.invalidateMembers(pid, nid, superseded);
	return true;
}

async function sweepPublicAppPools(
	deps: Pick<
		ApiDeps,
		'bucket' | 'services' | 'compute' | 'policy' | 'metrics' | 'backgroundWork' | 'publicApps'
	> & {
		sandbox: Pick<ApiDeps['sandbox'], 'persistWorkspace' | 'workdir' | 'sessionLifetime'>;
	},
	readSessions: (
		pid: ProjectId,
	) => ReturnType<ApiDeps['services']['sessions']['listActiveByProject']>,
	sweepSessions: ApiDeps['services']['sessions'],
	retirer: SessionRetirer,
): Promise<void> {
	const inert = inertPublicPools(deps.bucket);
	const next = new BoundedLruMap<string, string>(10_000);
	const admissions = new PublicAdmissionStore(deps.bucket);
	let visits = 0;
	let complete = true;
	const metrics: Metrics = {
		increment: (name, value, tags) => deps.metrics?.increment(name, value, tags),
		histogram: (name, value, tags) => deps.metrics?.histogram?.(name, value, tags),
		gauge: (name, value, tags) => {
			if (name === 'app_pool.visits') visits += value;
			else deps.metrics?.gauge(name, value, tags);
		},
	};
	const { deepLinks, projects, notebooks } = deps.services;
	const publicPolicy = deps.publicApps?.poolPolicy ?? DEFAULT_APP_POOL_POLICY;
	let cursor: string | undefined;
	do {
		const page = await deps.bucket.list({ prefix: paths.publicAppPoolsPrefix, cursor });
		await mapWithConcurrency(page.objects, 8, async (object) => {
			const match = /^_system\/public-app-pools\/([^/]+)\/([^/.]+)(\.integrations)?\.json$/.exec(
				object.key,
			);
			if (!match || !ProjectId.is(match[1]) || !NotebookId.is(match[2])) return;
			const pid = match[1];
			const nid = match[2];
			const isIntegrations = match[3] === '.integrations';
			const namespace: AppPoolNamespace = isIntegrations ? 'public-integrations' : 'public';
			try {
				const store = new AppPoolStore(deps.bucket, deps.metrics, namespace);
				if (object.etag && inert.etags.get(object.key) === object.etag) {
					next.set(object.key, object.etag);
					return;
				}
				const known = await store.readWithEtag(pid, nid);
				if (!known) return;
				const snapshot = known.value;
				if (
					snapshot.deleted_at !== undefined &&
					snapshot.members.length === 0 &&
					snapshot.assignments.length === 0
				) {
					next.set(object.key, known.etag);
					return;
				}
				if (
					snapshot.members.length === 0 &&
					snapshot.assignments.length === 0 &&
					!(await readSessions(pid)).some(
						(session) =>
							session.notebook_id === nid &&
							sessionAudience(session) === 'public' &&
							Boolean(session.allow_project_integrations) === isIntegrations,
					)
				) {
					return;
				}
				// Retire members whose access is gone: superseded, withdrawn, gated off, or labeled.
				await fenceSupersededPublicApps(
					deps,
					namespace,
					pid,
					nid,
					async () => {
						if (!deps.publicApps) return null;
						if (isIntegrations && !deps.publicApps.allowProjectIntegrations) return null;
						const [project, meta] = await Promise.all([
							projects.getProject(pid, { consistency: 'validated' }).catch(missingOnly),
							notebooks.getNotebookMeta(pid, nid).catch(missingOnly),
						]);
						if (!project || project.status === 'deleted' || project.security_labels !== undefined)
							return null;
						if (
							!meta ||
							meta.status === 'deleted' ||
							meta.preview ||
							meta.security_labels !== undefined
						)
							return null;
						return deepLinks.publicAccessState(pid, nid);
					},
					{ reservations: false },
				);
				const pool = new AppPoolService(
					deps.bucket,
					sweepSessions,
					publicPolicy,
					metrics,
					undefined,
					namespace,
				);
				await pool.reconcile(pid, nid, {
					// Direct connections carry no hub lease and cannot extend public idle time.
					probe: async () => 0,
					retire: async (member, session) => {
						if (!session) {
							const options = { owner: { projectId: pid, userId: member.user_id } };
							try {
								if (deps.compute.destroyExisting)
									await deps.compute.destroyExisting(member.sandbox_id, options);
								else if (deps.compute.connectExisting)
									await deps.compute.connectExisting(member.sandbox_id, options).destroy();
								else return false;
							} catch (error) {
								if (!(error instanceof NotFoundError)) throw error;
							}
							await admissions.release(member.session_id);
							return true;
						}
						return retirePublicSession(deps, retirer, session);
					},
				});
			} catch (error) {
				complete = false;
				logOperationalError(
					'public_app_pool_sweep_failed',
					{ operation: 'public_app_pool.sweep', project_id: pid, notebook_id: nid, namespace },
					error,
				);
			}
		});
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	if (complete) {
		inert.etags = next;
		if (deps.publicApps) deps.metrics?.gauge('public_app_pool.visits', visits);
	}
	if (deps.publicApps) await admissions.reap(deps.publicApps.maxLifetimeMs);
}
