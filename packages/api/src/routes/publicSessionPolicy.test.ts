import { assert, expect, it, vi } from 'vitest';
import { makeSession } from '@marimo-hub/core/testing';
import {
	createIntegrationId,
	AppPoolService,
	ConflictError,
	createNotebookId,
	createProjectId,
	createSessionId,
	paths,
	publicAppSessionOwner,
	publicAppVisitActor,
	PublicAdmissionStore,
} from '@marimo-hub/core';
import {
	createPublicTestApi,
	makePublicConfig,
	setupProjectAndNotebook,
	publishLink,
} from '../testing/publicApps';
import { readPublicAccess } from '../publicAccess';
import { publicSessionPolicy } from './publicSessionPolicy';

async function fixture() {
	const {
		bucket,
		project: { id: pid },
		notebook: { id: nid },
	} = await setupProjectAndNotebook();
	const config = makePublicConfig({ allowProjectIntegrations: true });
	const client = createPublicTestApi({ bucket, deps: { publicApps: config } });
	const { deps } = client;
	const slug = 'demo';
	await publishLink(client, pid, nid, { slug });
	const link = await deps.services.deepLinks.resolvePublic(slug);
	const grantId = link.access.grant_id!;
	const current = await readPublicAccess(deps, pid, nid, grantId);
	assert(current);
	const access = {
		config,
		clientHash: 'visitor',
		visitId: 'visit',
		slug,
		grantId,
		registrationId: link.registration_id,
		publication: current.publication,
	};
	return { client, deps, pid, nid, access, state: current.state };
}

it.each([false, true])('isolates every public launch (integrated: %s)', async (integrated) => {
	const { deps, pid, nid, access, state } = await fixture();
	const { config, publication, clientHash, visitId } = access;
	const approved = integrated
		? [{ id: createIntegrationId(), kind: 'postgres', name: 'reports', revision: 'rev' }]
		: [];
	publication.approved_integrations = approved;
	const policy = publicSessionPolicy(deps, pid, nid, access);
	const ownerId = publicAppSessionOwner(nid);
	expect(policy).toStrictEqual({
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
			isolatedEditor: false,
			ephemeral: false,
			profileOverrideEligible: false,
			restrictedViewerCredentials: true,
		},
		grants: { role: 'app-user', appReadOnly: true, attach: true, stop: false, surface: false },
		sandbox: {
			publicationFiles: publication.files,
			deploymentSecrets: false,
			maxLifetimeMs: config.maxLifetimeMs + 120000,
			sessionIdleTimeoutMs: config.idleTimeoutMs,
		},
		restoreFilesystemSnapshot: false,
		useWarmPool: false,
		appJobs: 'off',
		workspace: {
			entryNotebook: publication.entry_notebook,
			workspacePrefix: paths
				.project(pid)
				.notebook(nid)
				.publicPublicationRecord(publication.publication_id).filesPrefix,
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
		assertUnlabeled: expect.any(Function),
		reserve: expect.any(Function),
		release: expect.any(Function),
		bind: expect.any(Function),
	});
	expect(() => policy.assertUnlabeled(undefined, {})).toThrow('App link not found');
	const before = Date.now();
	const binding = await policy.bind();
	expect(Date.parse(binding.authorizationExpiresAt) - config.maxLifetimeMs).toBeGreaterThanOrEqual(
		before,
	);
	expect(Date.parse(binding.authorizationExpiresAt) - config.maxLifetimeMs).toBeLessThanOrEqual(
		Date.now(),
	);
	expect(binding.record).toStrictEqual({
		audience: 'public',
		public_publication_id: publication.publication_id,
		public_access_state: integrated ? `integrated:${state}` : state,
		idle_timeout_ms: config.idleTimeoutMs,
		source_version_id: undefined,
	});
	const id = createSessionId();
	using reserve = vi.spyOn(PublicAdmissionStore.prototype, 'reserve').mockResolvedValue(undefined);
	await policy.reserve(id, 1000);
	expect(reserve).toHaveBeenCalledWith(
		{
			project_id: pid,
			notebook_id: nid,
			session_id: id,
			integrations: false,
			expires_at: 1000 + config.maxLifetimeMs + 120000,
		},
		clientHash,
		config,
	);
	using release = vi.spyOn(PublicAdmissionStore.prototype, 'release');
	await policy.release(id);
	expect(release).toHaveBeenCalledWith(id);
	await expect(binding.recheckAccess({})).rejects.toThrow('App link not found');
	if (integrated) await expect(binding.recheckAccess()).rejects.toThrow('Public access');
	else await expect(binding.recheckAccess()).resolves.toBeUndefined();
});

it('rechecks the exact registration, grant, publication and admission state', async () => {
	const { client, deps, pid, nid, access } = await fixture();
	for (const change of [
		{ registrationId: 'other' },
		{ grantId: 'other' },
		{ publication: { ...access.publication, publication_id: 'other' } },
	]) {
		const binding = await publicSessionPolicy(deps, pid, nid, { ...access, ...change }).bind();
		await expect(binding.recheckAccess()).rejects.toThrow();
	}
	const binding = await publicSessionPolicy(deps, pid, nid, access).bind();
	await publishLink(client, pid, nid, { slug: 'another' });
	await expect(binding.recheckAccess()).rejects.toThrow('Public access');
});

it.each(['cold start', 'reuse'])('rechecks the live link twice during %s', async (path) => {
	const { client, deps, access } = await fixture();
	const visit = () =>
		client.app.request('/api/public/v1/visits', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ slug: access.slug }),
		});
	if (path === 'reuse') expect((await visit()).status).toBe(200);
	using resolve = vi.spyOn(deps.services.deepLinks, 'resolvePublic');
	using create = vi.spyOn(deps.compute, 'create');
	expect((await visit()).status).toBe(200);
	expect(create).toHaveBeenCalledTimes(path === 'reuse' ? 0 : 1);
	// Initial lookup, then either side of the kernel probe or after record creation and startup.
	expect(resolve).toHaveBeenCalledTimes(3);
});

it('rejects a link retargeted without changing its registration or grant', async () => {
	const { deps, pid, nid, access } = await fixture();
	const binding = await publicSessionPolicy(deps, pid, nid, access).bind();
	const link = await deps.services.deepLinks.resolvePublic(access.slug);
	using resolve = vi.spyOn(deps.services.deepLinks, 'resolvePublic');
	for (const change of [{ project_id: createProjectId() }, { notebook_id: createNotebookId() }]) {
		resolve.mockResolvedValueOnce({ ...link, target: { ...link.target, ...change } });
		await expect(binding.recheckAccess()).rejects.toThrow('App link not found');
	}
});

async function reuseFixture() {
	const { deps, pid, nid, access } = await fixture();
	const policy = publicSessionPolicy(deps, pid, nid, access);
	const binding = await policy.bind();
	const pool = new AppPoolService(
		deps.bucket,
		deps.services.sessions,
		policy.poolPolicy,
		deps.metrics,
		undefined,
		policy.poolNamespace,
	);
	const session = makeSession({
		project_id: pid,
		notebook_id: nid,
		mode: 'app',
		...binding.record,
	});
	return { pid, nid, pool, session, binding };
}

it('invalidates a reusable session with mismatched public access state', async () => {
	const { pid, nid, pool, session, binding } = await reuseFixture();
	using invalidate = vi.spyOn(pool, 'invalidate').mockResolvedValue(undefined);
	// Legacy sessions can pass matchesPublicState despite the wrong integration prefix.
	const stale = {
		...session,
		allow_project_integrations: true,
		public_access_state: `integrated:${session.public_access_state}`,
	};
	await expect(binding.reuse(pool, stale)).rejects.toThrow(ConflictError);
	expect(invalidate).toHaveBeenCalledWith(pid, nid, session.session_id);
});

it('discards the new visit generation if admission fails during reuse', async () => {
	const { pid, nid, pool, session, binding } = await reuseFixture();
	const failure = new Error('Admission failed');
	using join = vi.spyOn(PublicAdmissionStore.prototype, 'join').mockRejectedValue(failure);
	using discard = vi.spyOn(pool, 'discardVisit').mockResolvedValue(undefined);
	await expect(binding.reuse(pool, session, 'generation')).rejects.toBe(failure);
	expect(join).toHaveBeenCalledOnce();
	expect(discard).toHaveBeenCalledWith(pid, nid, 'generation');
});
