import { approvalsCurrent, isPublicDeepLink, UnavailableError } from '@marimo-hub/core';
import type { ProjectId, NotebookId, ApprovedIntegration, Session } from '@marimo-hub/core';
import type { ApiDeps } from './context';

type AccessDeps = Pick<ApiDeps, 'services' | 'integrations' | 'publicApps'>;

export async function reviewIntegrations(
	deps: AccessDeps,
	pid: ProjectId,
): Promise<ApprovedIntegration[]> {
	if (!deps.publicApps?.allowProjectIntegrations || !deps.integrations) return [];
	return (await deps.integrations.list(pid, { projectOnly: true }))
		.filter(
			(entry) =>
				entry.scope === 'project' &&
				entry.enabled &&
				entry.kind !== 'mcp_server' &&
				entry.kind !== 'otlp_traces',
		)
		.map(({ id, name, kind, updated_at }) => ({ id, name, kind, revision: updated_at }));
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
	const publication = await publicPublications.active(pid, nid);
	if (!publication) return null;
	const enabled = !!deps.publicApps?.allowProjectIntegrations;
	const binding = await publicPublications.bindIntegrations(
		pid,
		nid,
		publication,
		enabled,
		async () => {
			const links = (
				await deepLinks.list({ kind: 'app', project_id: pid, notebook_id: nid })
			).filter(isPublicDeepLink);
			const optedIn = links.some((link) => link.access.allow_project_integrations);
			if (optedIn && enabled && !deps.integrations)
				throw new UnavailableError('Cannot verify public app integrations.');
			return {
				approved_integrations: optedIn ? await reviewIntegrations(deps, pid) : [],
				excluded_grants: links
					.filter((link) => !link.access.allow_project_integrations)
					.map((link) => link.access.grant_id),
				blocked: optedIn && !enabled,
			};
		},
	);
	if (!binding) return null;
	if (
		binding.blocked ||
		(binding.approved.length > 0 &&
			!approvalsCurrent(binding.approved, await reviewIntegrations(deps, pid)))
	) {
		// Keep the sign-in fallback for private or missing links. A public app with
		// invalid approvals needs a visible error, while the sweeper needs a revoked state.
		if (grant) throw new PublicIntegrationsUnavailableError();
		return null;
	}
	const state = await deepLinks.publicAccessState(pid, nid, publication.publication_id);
	if (!state) return null;
	const approved = grant && binding.excluded?.includes(grant) ? [] : binding.approved;
	return { state, publication: { ...publication, approved_integrations: approved } };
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
) {
	if (!state) return false;
	const integrated = session.public_access_state?.startsWith(INTEGRATED_PREFIX) === true;
	if (session.public_access_state !== sessionAccessState(state, integrated)) return false;
	if (!approved) return true;
	const requiresIntegrations = approved.length > 0;
	if ((integrated || !!session.allow_project_integrations) !== requiresIntegrations) return false;
	if (session.status !== 'running') return true;
	const pins = session.integrations ?? [];
	return (
		pins.length === approved.length &&
		approved.every((entry) =>
			pins.some((pin) => pin.id === entry.id && pin.name === entry.name && pin.kind === entry.kind),
		)
	);
}
