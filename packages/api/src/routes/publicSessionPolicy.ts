import {
	ConflictError,
	Millis,
	NotFoundError,
	PUBLIC_SANDBOX_GRACE_MS,
	PublicAdmissionStore,
	isPublicDeepLink,
	paths,
	publicAppSessionOwner,
	publicAppVisitActor,
} from '@marimo-hub/core';
import type { AppPoolService, NotebookId, ProjectId, Session, SessionId } from '@marimo-hub/core';
import type { PublicAppsConfig, ResolvedApiDeps } from '../context';
import { matchesPublicState, readPublicAccess, sessionAccessState } from '../publicAccess';
import type { LaunchPublication } from '../publicAccess';

const ACCESS_CHANGED = 'Public access to this app changed. Retry shortly.';

export interface PublicSessionAccess {
	clientHash: string;
	slug: string;
	registrationId: string;
	grantId: string;
	/** The only source a public launch reads: its staged files, never the live workspace. */
	publication: LaunchPublication;
	visitId: string;
	config: PublicAppsConfig;
}

function assertUnlabeled(...labels: unknown[]) {
	if (labels.some((label) => label !== undefined)) throw new NotFoundError('App link not found');
}

export function publicSessionPolicy(
	deps: ResolvedApiDeps,
	pid: ProjectId,
	nid: NotebookId,
	publicAccess: PublicSessionAccess,
) {
	const { config, clientHash, publication, visitId } = publicAccess;
	const admissions = new PublicAdmissionStore(deps.bucket);
	const ownerId = publicAppSessionOwner(nid);
	const approved = publication.approved_integrations;
	const integrated = approved.length > 0;
	const maxLifetimeMs = Millis.of(config.maxLifetimeMs + PUBLIC_SANDBOX_GRACE_MS);
	const workspacePrefix = paths
		.project(pid)
		.notebook(nid)
		.publicPublicationRecord(publication.publication_id).filesPrefix;
	return {
		mode: 'app',
		poolNamespace: 'public',
		ownerId,
		actorId: publicAppVisitActor(visitId),
		poolPolicy: config.poolPolicy,
		clientHash,
		visitId,
		integrated,
		authorization: {
			role: 'app-user',
			ephemeral: false,
			profileOverrideEligible: false,
			restrictedViewerCredentials: true,
		},
		grants: { role: 'app-user', appReadOnly: true, attach: true, stop: false, surface: false },
		sandbox: {
			publicationFiles: publication.files,
			deploymentSecrets: false,
			maxLifetimeMs,
			sessionIdleTimeoutMs: config.idleTimeoutMs,
		},
		restoreFilesystemSnapshot: false,
		useWarmPool: false,
		appJobs: 'off',
		workspace: {
			entryNotebook: publication.entry_notebook,
			workspacePrefix,
			workspaceArchive: undefined,
			pullSourceGit: {},
		},
		poolVersionId: publication.version_id,
		integrations: {
			principal: { userId: ownerId, email: '' },
			restricted: !integrated,
			scope: 'project-only',
			approved,
			federatedCredentials: undefined,
		},
		assertUnlabeled,
		reserve(session_id: SessionId, operationExpiresAt: number) {
			return admissions.reserve(
				{
					project_id: pid,
					notebook_id: nid,
					session_id,
					integrations: false,
					expires_at: operationExpiresAt + maxLifetimeMs,
				},
				clientHash,
				config,
			);
		},
		release(sessionId: SessionId) {
			return admissions.release(sessionId);
		},
		async bind(firstMember = false) {
			// The visit checks only its own grant. Before the first member starts, recover
			// other slugs reclaimed by older writers so the next sweep sees the same state.
			const snapshot = (mode: 'indexed' | 'reconcile') =>
				deps.services.deepLinks.publicAccessSnapshot(pid, nid, undefined, undefined, mode);
			let admission = await snapshot(firstMember ? 'reconcile' : 'indexed');
			let canRepair = !firstMember;
			const record = {
				audience: 'public' as const,
				public_publication_id: publication.publication_id,
				public_access_state: sessionAccessState(admission?.state ?? null, integrated) ?? undefined,
				source_version_id: undefined,
				idle_timeout_ms: config.idleTimeoutMs,
			};
			const readLiveState = async () => {
				const liveLink = await deps.services.deepLinks.resolvePublic(publicAccess.slug);
				if (
					!isPublicDeepLink(liveLink) ||
					liveLink.registration_id !== publicAccess.registrationId ||
					liveLink.access.grant_id !== publicAccess.grantId ||
					liveLink.target.project_id !== pid ||
					liveLink.target.notebook_id !== nid
				) {
					throw new NotFoundError('App link not found');
				}
				const live = await readPublicAccess(deps, pid, nid, publicAccess.grantId);
				// The state read at admission may already name a newer publication than this launch serves.
				if (
					!live ||
					live.publication.approved_integrations.length !== approved.length ||
					live.publication.publication_id !== publication.publication_id
				) {
					throw new ConflictError(ACCESS_CHANGED);
				}
				return live.state;
			};
			const recheckAccess = async (...labels: unknown[]) => {
				assertUnlabeled(...labels);
				const state = await readLiveState();
				const retry = canRepair;
				canRepair = false;
				if (state === admission?.state) return;
				// Only recovered markers can account for the difference. Never absorb a grant change.
				const previous = admission;
				if (!retry || !previous?.inactive.size) throw new ConflictError(ACCESS_CHANGED);
				const repaired = await snapshot('reconcile');
				if (!repaired || repaired.state !== state) throw new ConflictError(ACCESS_CHANGED);
				const retained = repaired.links.filter((link) => !previous.inactive.has(link.slug));
				if (
					retained.length !== previous.links.length ||
					retained.some((link, i) => link.access.grant_id !== previous.links[i].access.grant_id) ||
					(await readLiveState()) !== repaired.state
				)
					throw new ConflictError(ACCESS_CHANGED);
				admission = repaired;
				record.public_access_state = sessionAccessState(repaired.state, integrated) ?? undefined;
			};

			return {
				authorizationExpiresAt: new Date(Date.now() + config.maxLifetimeMs).toISOString(),
				// Staged files outlive version pruning, so public sessions do not pin a version.
				record,
				recheckAccess,
				async reuse(appPool: AppPoolService, reusableCandidate: Session, newGeneration?: string) {
					await recheckAccess();
					if (
						reusableCandidate.public_access_state !== record.public_access_state ||
						!matchesPublicState(reusableCandidate, admission?.state ?? null, approved)
					) {
						await appPool.invalidate(pid, nid, reusableCandidate.session_id);
						throw new ConflictError('The app session ended. Retry shortly.');
					}
					if (newGeneration) {
						try {
							await admissions.join(
								{ project_id: pid, notebook_id: nid, session_id: reusableCandidate.session_id },
								clientHash,
								config,
							);
						} catch (error) {
							await appPool.discardVisit(pid, nid, newGeneration);
							throw error;
						}
					}
				},
			};
		},
	} as const;
}
