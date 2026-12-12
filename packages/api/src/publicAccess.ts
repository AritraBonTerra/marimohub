import {
	approvalsCurrent,
	isPublicAppIntegration,
	NotFoundError,
	reviewProjectIntegrations,
	mapWithConcurrency,
	BUCKET_SCAN_CONCURRENCY,
	UnavailableError,
} from '@marimo-hub/core';
import type { ProjectId, NotebookId, ApprovedIntegration, Session } from '@marimo-hub/core';
import type { ApiDeps } from './context';

type AccessDeps = Pick<ApiDeps, 'services' | 'integrations' | 'publicApps'>;

export function publicationPolicy(deps: AccessDeps) {
	return { enabled: !!deps.publicApps?.allowProjectIntegrations, integrations: deps.integrations };
}
export function reviewIntegrations(deps: AccessDeps, pid: ProjectId) {
	return reviewProjectIntegrations(publicationPolicy(deps), pid);
}

export class PublicIntegrationsUnavailableError extends UnavailableError {
	readonly name = 'PublicIntegrationsUnavailableError';
	constructor() {
		super('This app is unavailable. Ask its manager to review the published integrations.');
	}
}

export type LaunchPublication = NonNullable<
	Awaited<ReturnType<typeof readPublicAccess>>
>['publication'];

export async function readPublicAccess(
	deps: AccessDeps,
	pid: ProjectId,
	nid: NotebookId,
	grant?: string,
) {
	const { deepLinks, publicPublications } = deps.services;
	const binding = await publicPublications.bindIntegrations(
		pid,
		nid,
		deepLinks,
		publicationPolicy(deps),
	);
	if (!binding) return null;
	const { manifest, legacy } = binding;
	const snapshot = await deepLinks.publicAccessSnapshot(pid, nid, manifest.publication_id, grant);
	if (!snapshot) return null;
	const link = grant ? snapshot.links.find((l) => l.access.grant_id === grant) : undefined;
	if (grant && !link) return null;
	// A grant issued during rollback can opt into the frozen list, never expand it.
	const excluded =
		grant &&
		legacy &&
		(legacy.excluded_grants.includes(grant) ||
			(!legacy.included_grants?.includes(grant) && !link?.access.allow_project_integrations));
	const approved = excluded ? [] : binding.approved;
	let blocked = !excluded && binding.blocked;
	const versions = new Map<string, number>();
	if (!blocked && approved.length > 0) {
		const store = deps.integrations;
		const live = store
			? await mapWithConcurrency(approved, BUCKET_SCAN_CONCURRENCY, async ({ id }) => {
					try {
						const entry = await store.getEntry(pid, id);
						if (!isPublicAppIntegration(entry)) return [];
						versions.set(id, entry.current_version);
						return [{ id, name: entry.name, kind: entry.kind, revision: entry.updated_at }];
					} catch (error) {
						if (error instanceof NotFoundError) return [];
						throw error;
					}
				})
			: [];
		blocked = !approvalsCurrent(approved, live.flat());
	}
	if (grant && blocked) throw new PublicIntegrationsUnavailableError();
	return {
		state: snapshot.state,
		blocked,
		versions,
		publication: { ...manifest, approved_integrations: approved },
	};
}

export type PoolAccess = Awaited<ReturnType<typeof readPublicAccess>>;
export function matchesPoolAccess(session: Session, access: PoolAccess) {
	if (!access) return false;
	if (
		session.allow_project_integrations ||
		session.public_access_state?.startsWith(INTEGRATED_PREFIX)
	) {
		return (
			!access.blocked &&
			matchesPublicState(
				session,
				access.state,
				access.publication.approved_integrations,
				access.versions,
			)
		);
	}
	return matchesPublicState(session, access.state);
}

// Prefix integrated sessions so a rolled-back hub cannot reuse them for credential-free visits.
const INTEGRATED_PREFIX = 'integrated:';
export function sessionAccessState(state: string | null, integrated: boolean) {
	return state && integrated ? `${INTEGRATED_PREFIX}${state}` : state;
}

export function matchesPublicState(
	session: Session,
	state: string | null,
	approved?: readonly ApprovedIntegration[],
	versions?: ReadonlyMap<string, number>,
) {
	if (!state) return false;
	const integrated = session.public_access_state?.startsWith(INTEGRATED_PREFIX) === true;
	if (session.public_access_state !== sessionAccessState(state, integrated)) return false;
	if (!approved) return true;
	const legacy = !!session.allow_project_integrations;
	const requiresIntegrations = approved.length > 0;
	if (!legacy && integrated !== requiresIntegrations) return false;
	if (session.status !== 'running') return true;
	const pins = session.integrations ?? [];
	return (
		(legacy || pins.length === approved.length) &&
		new Set(pins.map((pin) => pin.id)).size === pins.length &&
		pins.every((pin) =>
			approved.some(
				(entry) =>
					entry.id === pin.id &&
					entry.name === pin.name &&
					entry.kind === pin.kind &&
					(!versions || versions.get(pin.id) === pin.version),
			),
		)
	);
}
