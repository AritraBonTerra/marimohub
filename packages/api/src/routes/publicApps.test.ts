import { captureLogEvents } from '../testing/logs';
import { afterEach, assert, describe, expect, it, vi } from 'vitest';
import {
	ALL_APP_POOL_NAMESPACES,
	OrgIntegrationsStore,
	AppPoolStore,
	AppPoolService,
	SandboxProvisioner,
	WarmPoolService,
	WarmPoolStore,
	createServices,
	ProjectIntegrationsStore,
	defaultRegistry,
	paths,
	Millis,
	PublicAdmissionStore,
	PublicPublicationManifestSchema,
	PublicPublicationHeadSchema,
	PublicPublicationService,
	NotFoundError,
	StoredObjectError,
	NotebookMetaSchema,
	SessionId,
	createSessionId,
	createNotebookId,
	sessionAppPoolNamespace,
	sessionAudience,
	SubdomainExposure,
} from '@marimo-hub/core';

import {
	ACTOR,
	fakeComputeFrom,
	localResourceSecurity,
	makeFakeCompute,
	makeFakeSandbox,
	makeSubjectContext,
	uid,
} from '@marimo-hub/core/testing';
import type { ApiDeps } from '../context';
import { createInitializedBucket, expectError, expectOk, makeTestWif } from '../testing';
import type { TestApiOptions } from '../testing';
import { PublicAppInfoSchema, PublicAppVisitSchema, PUBLIC_VISIT_TOKEN_HEADER } from './publicApps';
import {
	CLIENT_REQUESTS_PER_MINUTE,
	MAX_CONCURRENT_WAITERS,
	publicAppLimits,
} from './publicAppLimits';
import {
	makePublicConfig,
	createPublicTestApi as createTestApi,
	setupProjectAndNotebook,
	publishLink,
} from '../testing/publicApps';
import { makeFakeSnapshotCompute } from '../testing/snapshotCompute';
import { retirePublicApps } from '../shared';
import { sweepAppPools } from '../appPools';

async function openVisit(client: ReturnType<typeof createTestApi>, slug: string) {
	return expectOk(
		await client.app.request('/api/public/v1/visits', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ slug }),
		}),
		PublicAppVisitSchema.parse,
	);
}

afterEach(() => vi.restoreAllMocks());

describe('Public app links', () => {
	it.each(['fresh', 'visit', 'grantless'])(
		'launches a legacy rename after indexing (%s read first)',
		async (firstRead) => {
			const { bucket, services, project, notebook } = await setupProjectAndNotebook();
			const client = createTestApi({ bucket, deps: { publicApps: makePublicConfig() } });
			await publishLink(client, project.id, notebook.id, { slug: 'original' });
			const old = await services.deepLinks.resolvePublic('original');
			const nb = paths.project(project.id).notebook(notebook.id);
			expect(await bucket.head(nb.deepLinkCandidates)).not.toBeNull();
			const next = {
				...old,
				slug: 'renamed',
				registration_id: '01J00000000000000000000001',
				access: { ...old.access, grant_id: '01J00000000000000000000002' },
			};
			await bucket.put(nb.deepLinkIndex(next.slug), '');
			if (firstRead !== 'fresh') {
				const held = await services.deepLinks.register(next.slug, old.target, ACTOR);
				await services.deepLinks.release(next.slug, old.target, held.registration_id);
			}
			await bucket.put(
				paths.deepLink(old.slug),
				JSON.stringify({ schema_version: 1, released: true, registration_id: old.registration_id }),
			);
			await bucket.put(paths.deepLink(next.slug), JSON.stringify(next));
			if (firstRead === 'visit') await openVisit(client, next.slug);
			if (firstRead === 'grantless')
				expect(
					(await services.deepLinks.publicAccessSnapshot(project.id, notebook.id))?.links,
				).toEqual([next]);
			expect(await services.deepLinks.list(old.target)).toEqual([next]);
			expect(
				(await services.deepLinks.publicAccessSnapshot(project.id, notebook.id))?.links,
			).toEqual([next]);
			if (firstRead !== 'visit') await openVisit(client, next.slug);
		},
	);

	it('keeps a cold start through the next sweep when rollback reclaimed another slug', async () => {
		const { bucket, services, project, notebook } = await setupProjectAndNotebook();
		const client = createTestApi({ bucket, deps: { publicApps: makePublicConfig() } });
		await publishLink(client, project.id, notebook.id, { slug: 'original' });
		const original = await services.deepLinks.resolvePublic('original');
		const held = await services.deepLinks.register('second', original.target, ACTOR);
		await services.deepLinks.release(held.slug, held.target, held.registration_id);
		// The older writer reuses the marker without updating the inactive candidate.
		await bucket.put(
			paths.deepLink(held.slug),
			JSON.stringify({
				...original,
				slug: held.slug,
				registration_id: '01J00000000000000000000001',
				access: { ...original.access, grant_id: '01J00000000000000000000002' },
			}),
		);

		await openVisit(client, original.slug);
		const sessions = await services.sessions.listActivePublicApps();
		expect(sessions).toHaveLength(1);
		await sweepAppPools(client.deps);
		expect(await services.sessions.listActivePublicApps()).toMatchObject([
			{ session_id: sessions[0].session_id },
		]);
	});

	it('logs resolved public IDs without the slug, query or token on failure', async () => {
		const { bucket, project, notebook } = await setupProjectAndNotebook();
		const client = createTestApi({ bucket, deps: { publicApps: makePublicConfig() } });
		const slug = 'sensitive-slug';
		await publishLink(client, project.id, notebook.id, { slug });
		vi.spyOn(client.deps.services.projects, 'getProject').mockRejectedValueOnce(new Error(slug));
		const logs = captureLogEvents('request_error');
		const response = await client.app.request(`/api/public/v1/apps/${slug}?private=query-value`, {
			headers: { [PUBLIC_VISIT_TOKEN_HEADER]: 'secret-token' },
		});
		expect(response.status).toBe(503);
		expect(logs.events()).toMatchObject([{ project_id: project.id, notebook_id: notebook.id }]);
		expect(JSON.stringify(logs.events())).not.toMatch(/sensitive-slug|query-value|secret-token/);
	});

	it.each([false, true])(
		'withholds WIF from public visits (credentials endpoint: %s)',
		async (credentialsEndpoint) => {
			const { bucket, services, project, notebook } = await setupProjectAndNotebook();
			const { instance, calls } = makeFakeSandbox();
			const mint = vi.fn(async () => 'jwt');
			const client = createTestApi({
				bucket,
				compute: fakeComputeFrom(instance),
				deps: {
					publicApps: makePublicConfig(),
					wif: makeTestWif({ defaultEnabled: true, credentialsEndpoint, mint }),
					sandbox: {
						bucket: { name: 'test', endpoint: '' },
						hostname: 'localhost',
						workdir: '/workspace',
						persistWorkspace: 'source',
						appBaseUrl: 'https://hub.example.com',
					},
				},
			});
			await publishLink(client, project.id, notebook.id, { slug: 'restricted' });
			await openVisit(client, 'restricted');
			expect(
				calls.setEnvVars.flatMap((vars) =>
					Object.keys(vars).filter((key) => key.startsWith('AWS_')),
				),
			).toEqual([]);
			expect(mint).not.toHaveBeenCalled();
			expect(await services.sessions.listActivePublicApps()).toMatchObject([
				{ restricted_viewer_credentials: true },
			]);
		},
	);

	it('returns uniform 404 when gate is off, link is private, or slug is missing', async () => {
		const { bucket, project, notebook } = await setupProjectAndNotebook();
		const manager = createTestApi({ bucket });
		const base = `/projects/${project.id}/notebooks/${notebook.id}/deep-links`;
		const link = await expectOk(
			await manager.request('POST', base, { slug: 'sales' }),
			'deep-links.register',
		);

		// Enabling fails with 422 while deployment gate is off.
		await expectError(
			await manager.request('PATCH', `${base}/sales`, {
				registration_id: link.registration_id,
				expected_grant_id: null,
				access: { mode: 'public' },
			}),
			422,
		);

		const anonGateOff = createTestApi({
			bucket,
			deps: { authenticator: { authenticate: async () => null } },
		});
		expect((await anonGateOff.app.request('/api/public/v1/apps/sales')).status).toBe(404);
		expect((await anonGateOff.app.request('/api/public/v1/apps/does-not-exist')).status).toBe(404);

		// With gate on, private link still returns uniform 404.
		const anonGateOn = createTestApi({
			bucket,
			deps: {
				authenticator: { authenticate: async () => null },
				publicApps: makePublicConfig(),
			},
		});
		const privateRes = await anonGateOn.app.request('/api/public/v1/apps/sales');
		const missingRes = await anonGateOn.app.request('/api/public/v1/apps/does-not-exist');
		expect(privateRes.status).toBe(404);
		expect(missingRes.status).toBe(404);
		expect(await privateRes.json()).toEqual(await missingRes.json());
	});

	it.each(['deep link', 'project', 'notebook'] as const)(
		'reports a retryable error when the %s lookup fails',
		async (failing) => {
			const { bucket, services, project, notebook } = await setupProjectAndNotebook();
			const { deps, app, request } = createTestApi({
				bucket,
				deps: { publicApps: makePublicConfig() },
			});
			const base = `/projects/${project.id}/notebooks/${notebook.id}/deep-links`;
			const link = await expectOk(
				await request('POST', base, { slug: 'sales' }),
				'deep-links.register',
			);
			await expectOk(
				await request('PATCH', `${base}/sales`, {
					registration_id: link.registration_id,
					expected_grant_id: null,
					access: { mode: 'public' },
				}),
			);
			const { deepLinks, projects, notebooks } = deps.services ?? services;
			const fail = Object.assign(
				new Error('secret storage detail\n    at visitor-token', {
					cause: new StoredObjectError('stored.json', 'schema_mismatch', {
						issues: [{ path: 'files.0', code: 'invalid_type' }],
					}),
				}),
				{ operation: 'get' },
			);
			if (failing === 'deep link') vi.spyOn(deepLinks, 'resolvePublic').mockRejectedValue(fail);
			if (failing === 'project') vi.spyOn(projects, 'getProject').mockRejectedValue(fail);
			if (failing === 'notebook') vi.spyOn(notebooks, 'getNotebookMeta').mockRejectedValue(fail);

			using logs = vi.spyOn(console, 'log').mockImplementation(() => {});
			const res = await app.request('/api/public/v1/apps/sales', {
				headers: {
					'X-Request-Id': 'visitor-token',
					'X-Forwarded-For': '192.0.2.42',
					[PUBLIC_VISIT_TOKEN_HEADER]: 'visitor-token',
				},
			});
			expect(res.status).toBe(503);
			const id = res.headers.get('X-Request-Id');
			expect(id).toBeTruthy();
			const lines = JSON.stringify(logs.mock.calls);
			expect(lines).toContain(id);
			expect(lines).toContain('publicApps.test.ts');
			expect(lines).toContain('stored.json');
			expect(lines).toContain('files.0');
			expect(lines).toContain('error_operation');
			expect(lines).not.toMatch(/secret storage detail|visitor-token|192\.0\.2\.42/);
			expect(await res.text()).not.toContain('secret storage detail');
		},
	);

	it('enforces session-only enable, manager role, multi-segment slugs, strict hub isolation, and hard revocation', async () => {
		const { bucket, services, project, notebook } = await setupProjectAndNotebook();
		const publicApps = makePublicConfig();
		const manager = createTestApi({ bucket, deps: { publicApps } });
		const base = `/projects/${project.id}/notebooks/${notebook.id}/deep-links`;

		// Multi-segment slug colliding with `/visits/current` must work unambiguously!
		const slug = 'a/visits/current';
		const link = await expectOk(
			await manager.request('POST', base, { slug }),
			'deep-links.register',
		);

		// PAT callers cannot enable public access (SESSION_ONLY_SECURITY).
		const patManager = createTestApi({
			bucket,
			deps: {
				publicApps,
				authenticator: {
					authenticate: async () => ({
						id: ACTOR,
						email: 'actor@test.local',
						credential: { kind: 'personal-access-token' },
					}),
				},
			},
		});
		await expectError(
			await patManager.request('PATCH', `${base}/${slug}`, {
				registration_id: link.registration_id,
				expected_grant_id: null,
				access: { mode: 'public' },
			}),
			403,
		);

		// Non-manager (editor) cannot publish.
		const editorId = uid('editor');
		await services.projects.addMember(project.id, { user_id: editorId }, 'editor', ACTOR);
		const editorApi = createTestApi({ bucket, userId: editorId, deps: { publicApps } });
		await expectError(
			await editorApi.request('PATCH', `${base}/${slug}`, {
				registration_id: link.registration_id,
				expected_grant_id: null,
				access: { mode: 'public' },
			}),
			403,
		);

		// Manager enables public access over interactive session.
		const published = await expectOk(
			await manager.request('PATCH', `${base}/${slug}`, {
				registration_id: link.registration_id,
				expected_grant_id: null,
				access: { mode: 'public' },
			}),
			'deep-links.updateAccess',
		);
		expect(published.access.mode).toBe('public');
		expect(published.access.grant_id).toBeTruthy();

		const compute = makeFakeCompute();
		const anon = createTestApi({
			bucket,
			compute,
			deps: {
				authenticator: { authenticate: async () => null },
				publicApps,
				sandbox: {
					...manager.deps.sandbox,
					exposure: new SubdomainExposure(),
					appBaseUrl: 'https://hub.example.com',
				},
			},
		});

		const resolveRes = await anon.app.request(`/api/public/v1/apps/${slug}`);
		expect(resolveRes.status).toBe(200);
		expect(resolveRes.headers.get('x-robots-tag')).toBe('noindex, nofollow');
		expect(resolveRes.headers.get('cache-control')).toBe('no-store');
		const resolved = await expectOk(resolveRes, PublicAppInfoSchema.parse);
		expect(resolved.title).toBe('Sales Dashboard');
		expect(resolved.slug).toBe(slug);
		// Must never leak internal identifiers.
		expect(JSON.stringify(resolved)).not.toContain(project.id);
		expect(JSON.stringify(resolved)).not.toContain(notebook.id);

		// Cross-origin POST is rejected by CSRF guard.
		const csrfRes = await anon.app.request('/api/public/v1/visits', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Origin: 'https://evil.example.net',
				'Sec-Fetch-Site': 'cross-site',
			},
			body: JSON.stringify({ slug }),
		});
		expect(csrfRes.status).toBe(403);

		// Start public visit.
		const startRes = await anon.app.request('/api/public/v1/visits', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ slug }),
		});
		expect(startRes.status).toBe(200);
		const visitBody = await expectOk(startRes, PublicAppVisitSchema.parse);
		expect(visitBody.status).toBe('running');
		expect(visitBody.visit_token.startsWith('v1.')).toBe(true);
		expect(startRes.headers.get('set-cookie')).toBeNull();

		assert(visitBody.sandbox_url);
		expect(new URL(visitBody.sandbox_url).host).not.toBe('hub.example.com');

		// Visit token MUST NOT grant access to any authenticated `/api/v1/*` route.
		const meRes = await anon.app.request('/api/v1/me', {
			headers: {
				[PUBLIC_VISIT_TOKEN_HEADER]: visitBody.visit_token,
				Authorization: `Bearer ${visitBody.visit_token}`,
				Cookie: `mh_public_visit=${visitBody.visit_token}`,
			},
		});
		expect(meRes.status).toBe(401);
		const projectsRes = await anon.app.request(
			`/api/v1/projects/${project.id}/notebooks/${notebook.id}`,
			{
				headers: {
					[PUBLIC_VISIT_TOKEN_HEADER]: visitBody.visit_token,
					Cookie: `mh_public_visit=${visitBody.visit_token}`,
				},
			},
		);
		expect(projectsRes.status).toBe(401);

		// Heartbeat succeeds with X-MH-Visit-Token.
		const hbRes = await anon.app.request('/api/public/v1/visits/heartbeat', {
			method: 'POST',
			headers: { [PUBLIC_VISIT_TOKEN_HEADER]: visitBody.visit_token },
		});
		expect(hbRes.status).toBe(200);

		// Verify public session was created with audience: 'public' and does not count toward member project cap.
		const projectApps = await services.sessions.listActiveAppsForProject(project.id);
		expect(projectApps).toHaveLength(0);
		const publicSessions = await services.sessions.listActivePublicApps();
		expect(publicSessions).toHaveLength(1);
		expect(sessionAudience(publicSessions[0])).toBe('public');

		// Disable works even when deployment gate is turned off, and immediately destroys live public sandbox!
		const managerGateOff = createTestApi({ bucket, compute });
		const disabled = await expectOk(
			await managerGateOff.request('PATCH', `${base}/${slug}`, {
				registration_id: link.registration_id,
				expected_grant_id: published.access.grant_id,
				access: { mode: 'inherit' },
			}),
			'deep-links.updateAccess',
		);
		expect(disabled.access).toEqual({ mode: 'inherit' });

		// The old token immediately fails and the sandbox behind the copied URL is gone.
		const hbAfterRevoke = await anon.app.request('/api/public/v1/visits/heartbeat', {
			method: 'POST',
			headers: { [PUBLIC_VISIT_TOKEN_HEADER]: visitBody.visit_token },
		});
		expect(hbAfterRevoke.status).toBe(404);
		expect(await services.sessions.listActivePublicApps()).toHaveLength(0);

		// Re-enabling rotates grant_id so old tokens are never revived.
		const republished = await expectOk(
			await manager.request('PATCH', `${base}/${slug}`, {
				registration_id: link.registration_id,
				expected_grant_id: null,
				access: { mode: 'public' },
			}),
			'deep-links.updateAccess',
		);
		expect(republished.access.grant_id).not.toBe(published.access.grant_id);
		const hbOldTokenAfterRepublish = await anon.app.request('/api/public/v1/visits/heartbeat', {
			method: 'POST',
			headers: { [PUBLIC_VISIT_TOKEN_HEADER]: visitBody.visit_token },
		});
		expect(hbOldTokenAfterRepublish.status).toBe(404);
	});

	it('bounds public sandboxes without changing member app sandboxes', async () => {
		const { bucket, services, project, notebook } = await setupProjectAndNotebook();
		await services.notebooks.setFsSnapshot(project.id, notebook.id, {
			snapshot_id: 'snap-editor',
			captured_at: new Date().toISOString(),
		});
		const fake = makeFakeSandbox();
		const compute = makeFakeSnapshotCompute(fake.instance);
		const create = vi.spyOn(compute, 'create');
		const client = createTestApi({
			bucket,
			compute,
			deps: {
				publicApps: makePublicConfig({
					maxLifetimeMs: Millis.minutes(30),
					idleTimeoutMs: Millis.minutes(3),
				}),
			},
		});
		const base = `/projects/${project.id}/notebooks/${notebook.id}`;

		await expectOk(await client.request('POST', `${base}/sessions`, { mode: 'app' }));
		expect(create).not.toHaveBeenCalled();
		expect(compute.createFromSnapshot).toHaveBeenCalledOnce();
		const memberOptions = compute.createFromSnapshot.mock.calls[0][2];
		expect(memberOptions).not.toHaveProperty('maxLifetimeMs');
		expect(memberOptions).not.toHaveProperty('deploymentSecrets');
		expect(fake.calls.setEnvVars.some((vars) => 'MARIMOHUB_APP_JOBS' in vars)).toBe(false);
		compute.createFromSnapshot.mockClear();

		const link = await expectOk(
			await client.request('POST', `${base}/deep-links`, { slug: 'bounds' }),
			'deep-links.register',
		);
		await expectOk(
			await client.request('PATCH', `${base}/deep-links/bounds`, {
				registration_id: link.registration_id,
				expected_grant_id: null,
				access: { mode: 'public' },
			}),
		);
		await expectOk(
			await client.app.request('/api/public/v1/visits', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ slug: 'bounds' }),
			}),
		);
		expect(compute.createFromSnapshot).not.toHaveBeenCalled();
		expect(create).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({
				reuse: false,
				maxLifetimeMs: Millis.minutes(32),
				sessionIdleTimeoutMs: Millis.minutes(3),
				deploymentSecrets: false,
			}),
		);
		expect((await services.sessions.listActivePublicApps())[0].idle_timeout_ms).toBe(
			Millis.minutes(3),
		);
		expect(fake.calls.setEnvVars).toContainEqual(
			expect.objectContaining({ MARIMOHUB_APP_JOBS: 'off' }),
		);
	});

	it.each([false, true])(
		'keeps member controls off public pools (project integrations: %s)',
		async (allowProjectIntegrations) => {
			const { bucket, services, project, notebook } = await setupProjectAndNotebook();
			const namespace = 'public';
			const client = createTestApi({
				bucket,
				compute: makeFakeCompute(),
				deps: { publicApps: makePublicConfig({ allowProjectIntegrations }) },
			});
			await publishLink(client, project.id, notebook.id, {
				slug: 'demo',
			});
			const sessionsPath = `/projects/${project.id}/notebooks/${notebook.id}/sessions`;
			const member = await expectOk(
				await client.request('POST', sessionsPath, { mode: 'app', app_visit_id: 'member' }),
				'sessions.create',
			);
			const { visit_token } = await openVisit(client, 'demo');
			const [{ session_id: publicId }] = await services.sessions.listActivePublicApps();
			const readPools = () =>
				Promise.all(
					ALL_APP_POOL_NAMESPACES.map((ns) =>
						new AppPoolStore(bucket, undefined, ns).read(project.id, notebook.id),
					),
				);

			const { items } = await expectOk(
				await client.request('GET', `/projects/${project.id}/sessions`),
				'sessions.list',
			);
			const listed = new Map(items.map((session) => [session.session_id, session]));
			expect(listed.get(publicId)).toMatchObject({
				app_pool: { state: 'ready', users: 1, max_users: 5 },
				can: { attach: false, stop: true },
			});
			expect(listed.get(publicId)?.sandbox_url).toBeUndefined();
			expect(listed.get(member.session_id)).toMatchObject({
				app_pool: { state: 'ready', users: 1 },
				can: { attach: true },
			});

			const before = await readPools();
			const visit = { visit_id: 'member', generation: member.app_assignment!.generation };
			await expectError(
				await client.request('POST', `${sessionsPath}/${publicId}/heartbeat`, visit),
				404,
			);
			await expectError(
				await client.request('POST', `${sessionsPath}/${publicId}/leave`, visit),
				404,
			);
			await expectError(
				await client.request('POST', sessionsPath, {
					mode: 'app',
					replace_app_session_id: publicId,
				}),
				404,
			);
			expect(await readPools()).toEqual(before);

			const pool = () =>
				new AppPoolStore(bucket, undefined, namespace).read(project.id, notebook.id);
			expect((await pool())?.assignments).toHaveLength(1);
			await expectOk(await client.request('DELETE', `${sessionsPath}/${publicId}?wait=true`));
			expect(await pool()).toMatchObject({
				members: [{ session_id: publicId, state: 'retiring' }],
				assignments: [],
			});
			expect(
				(await new AppPoolStore(bucket).read(project.id, notebook.id))?.assignments,
			).toHaveLength(1);

			// The stopped visit ends, and the same public link still opens a new sandbox.
			const heartbeat = await client.app.request('/api/public/v1/visits/heartbeat', {
				method: 'POST',
				headers: { [PUBLIC_VISIT_TOKEN_HEADER]: visit_token },
			});
			expect(heartbeat.status).toBe(404);
			expect((await openVisit(client, 'demo')).status).toBe('running');
		},
	);

	it('tells a visitor who joins late how long the shared session has left', async () => {
		const { bucket, project, notebook } = await setupProjectAndNotebook();
		const client = createTestApi({
			bucket,
			compute: makeFakeCompute(),
			deps: { publicApps: makePublicConfig({ maxLifetimeMs: Millis.minutes(30) }) },
		});
		await publishLink(client, project.id, notebook.id, { slug: 'late' });
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			const opened = Date.now();
			const first = await openVisit(client, 'late');
			expect(first.session_seconds_remaining).toBeGreaterThan(29 * 60);
			expect(first.session_seconds_remaining).toBeLessThanOrEqual(30 * 60);

			vi.setSystemTime(opened + Millis.minutes(10));
			const second = await openVisit(client, 'late');
			expect(second.sandbox_url).toBe(first.sandbox_url);
			for (const [method, path] of [
				['GET', 'current'],
				['POST', 'heartbeat'],
			] as const) {
				const visit = await expectOk(
					await client.app.request(`/api/public/v1/visits/${path}`, {
						method,
						headers: { [PUBLIC_VISIT_TOKEN_HEADER]: second.visit_token },
					}),
					PublicAppVisitSchema.parse,
				);
				expect(visit.session_seconds_remaining).toBeLessThanOrEqual(20 * 60);
				expect(visit.session_seconds_remaining).toBeGreaterThan(19 * 60);
			}
			expect(second.session_seconds_remaining).toBeLessThanOrEqual(20 * 60);
		} finally {
			vi.useRealTimers();
		}
	});

	it('throttles a client by its rightmost X-Forwarded-For hop while other clients succeed', async () => {
		const { bucket, project, notebook } = await setupProjectAndNotebook();
		const client = createTestApi({ bucket, deps: { publicApps: makePublicConfig() } });
		await publishLink(client, project.id, notebook.id, { slug: 'sales' });
		const resolve = (forwardedFor: string) =>
			client.app.request('/api/public/v1/apps/sales', {
				headers: { 'X-Forwarded-For': forwardedFor },
			});
		vi.spyOn(Date, 'now').mockReturnValue(Date.now());

		// Rotating the client-controlled leftmost hops does not change the key.
		for (let i = 0; i < CLIENT_REQUESTS_PER_MINUTE.resolve; i++) {
			expect((await resolve(`10.0.${i}.1, 203.0.113.7`)).status).toBe(200);
		}
		const throttled = await resolve('198.51.100.1, 203.0.113.7');
		expect(throttled.status).toBe(429);
		expect(Number(throttled.headers.get('Retry-After'))).toBeGreaterThan(0);
		expect(await throttled.json()).toMatchObject({
			success: false,
			error: { code: 'RESOURCE_EXHAUSTED' },
		});
		expect((await resolve('203.0.113.8')).status).toBe(200);
	});

	it('an unknown-slug flood takes no per-slug start budget keys', async () => {
		const publicApps = makePublicConfig();
		const client = createTestApi({ bucket: await createInitializedBucket(), deps: { publicApps } });
		for (let i = 0; i < 20; i++) {
			const res = await client.app.request('/api/public/v1/visits', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `203.0.113.${i}` },
				body: JSON.stringify({ slug: `missing-${i}` }),
			});
			expect(res.status).toBe(404);
		}
		expect(publicAppLimits(publicApps).known.size).toBe(0);
	});

	it('retires a dead public sandbox in its own pool', async () => {
		const { bucket, services, project, notebook } = await setupProjectAndNotebook();
		const client = createTestApi({
			bucket,
			compute: makeFakeCompute(),
			deps: { publicApps: makePublicConfig(), kernelProbe: async () => 'dead' },
		});
		await publishLink(client, project.id, notebook.id, { slug: 'dead' });
		await openVisit(client, 'dead');
		const [{ session_id: publicId }] = await services.sessions.listActivePublicApps();

		await client.app.request('/api/public/v1/visits', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ slug: 'dead' }),
		});
		const pool = await new AppPoolStore(bucket, undefined, 'public').read(project.id, notebook.id);
		expect(pool?.assignments.some((item) => item.session_id === publicId)).toBe(false);
		expect(await new AppPoolStore(bucket).read(project.id, notebook.id)).toBeNull();
	});

	it('downgrades public links and retires public sandboxes when security labels are added', async () => {
		const { bucket, services, project, notebook } = await setupProjectAndNotebook();
		const publicApps = makePublicConfig();
		const compute = makeFakeCompute();
		const resourceSecurity = localResourceSecurity(
			['public', 'internal', 'restricted'],
			makeSubjectContext({ classification: 'restricted', compartments: ['finance'] }),
		);
		const superAdmin = createTestApi({
			bucket,
			compute,
			deps: {
				publicApps,
				resourceSecurity,
				policy: { superAdmins: [`${ACTOR}@example.com`] },
			},
		});
		const anon = createTestApi({
			bucket,
			compute,
			deps: {
				authenticator: { authenticate: async () => null },
				publicApps,
				resourceSecurity,
			},
		});
		const base = `/projects/${project.id}/notebooks/${notebook.id}/deep-links`;
		const link = await expectOk(
			await superAdmin.request('POST', base, { slug: 'kpi' }),
			'deep-links.register',
		);
		await expectOk(
			await superAdmin.request('PATCH', `${base}/kpi`, {
				registration_id: link.registration_id,
				expected_grant_id: null,
				access: { mode: 'public' },
			}),
			'deep-links.updateAccess',
		);
		const startRes = await anon.app.request('/api/public/v1/visits', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ slug: 'kpi' }),
		});
		expect(startRes.status).toBe(200);
		expect(await services.sessions.listActivePublicApps()).toHaveLength(1);

		// Adding a security label to the notebook downgrades the link and terminates the public sandbox.
		await expectOk(
			await superAdmin.request(
				'PUT',
				`/projects/${project.id}/notebooks/${notebook.id}/security-labels`,
				{
					classification: 'restricted',
					compartments: ['finance'],
				},
			),
		);
		const updatedLink = await services.deepLinks.resolve('kpi');
		expect(updatedLink.access).toEqual({ mode: 'inherit' });
		expect((await anon.app.request('/api/public/v1/apps/kpi')).status).toBe(404);
		await sweepAppPools(anon.deps);
		expect(await services.sessions.listActivePublicApps()).toHaveLength(0);
	});
});

/** One recorded sandbox per id, whose destruction can be made to fail or whose start to wait. */
function trackedCompute() {
	const destroyed = new Set<string>();
	const state = { failDestroy: false, exposeGate: undefined as Promise<void> | undefined };
	const attach = (id: string) => {
		const { instance } = makeFakeSandbox();
		return {
			...instance,
			exposePort: async (...args: Parameters<typeof instance.exposePort>) => {
				await state.exposeGate;
				return instance.exposePort(...args);
			},
			destroy: async () => {
				if (state.failDestroy) throw new Error('provider unavailable');
				destroyed.add(id);
			},
		};
	};
	return {
		destroyed,
		state,
		compute: { ...makeFakeCompute(), create: attach, connectExisting: attach },
	};
}

describe('Public access changes', () => {
	async function setup({
		allowProjectIntegrations = true,
		links = [{ slug: 'one' }, { slug: 'two' }],
		sleep,
		deps = {},
	}: {
		allowProjectIntegrations?: boolean;
		links?: { slug: string }[];
		sleep?: ApiDeps['sleep'];
		deps?: TestApiOptions['deps'];
	} = {}) {
		const { bucket, services, project, notebook } = await setupProjectAndNotebook();
		const tracked = trackedCompute();
		const client = createTestApi({
			bucket,
			compute: tracked.compute,
			deps: { publicApps: makePublicConfig({ allowProjectIntegrations }), sleep, ...deps },
		});
		const base = `/projects/${project.id}/notebooks/${notebook.id}`;
		const registered = new Map<string, string>();
		for (const link of links)
			registered.set(
				link.slug,
				(await publishLink(client, project.id, notebook.id, link)).registration_id,
			);
		const setAccess = async (slug: string, access: object) =>
			client.request('PATCH', `${base}/deep-links/${slug}`, {
				registration_id: registered.get(slug),
				expected_grant_id: (await services.deepLinks.resolve(slug)).access.grant_id ?? null,
				access,
			});
		const remove = (slug: string) =>
			client.request(
				'DELETE',
				`${base}/deep-links/${slug}?registration_id=${registered.get(slug)}`,
			);
		const heartbeat = async (token: string) =>
			(
				await client.app.request('/api/public/v1/visits/heartbeat', {
					method: 'POST',
					headers: { [PUBLIC_VISIT_TOKEN_HEADER]: token },
				})
			).status;
		const commitPrivate = async (slug: string) =>
			services.deepLinks.setAccess(
				slug,
				{ kind: 'app', project_id: project.id, notebook_id: notebook.id },
				registered.get(slug)!,
				{
					mode: 'inherit',
					expected_grant_id: (await services.deepLinks.resolvePublic(slug)).access.grant_id!,
				},
				ACTOR,
			);
		const live = () => services.sessions.listActivePublicApps();
		let added = 0;
		/** A publish request that differs from the active publication, so it is not a no-op. */
		const changedPublication = async () => {
			const path = `data/${++added}.csv`;
			await bucket.put(
				paths.project(project.id).notebook(notebook.id).workspaceFile(path),
				new TextEncoder().encode('a,b\n'),
			);
			const preview = await expectOk(
				await client.request('GET', `${base}/deep-links/publish-preview`),
				'deep-links.publishPreview',
			);
			return {
				version_id: preview.version_id,
				approved_integrations: [],
				expected_publication_id: preview.publication?.publication_id ?? null,
				files: preview.files
					.filter((file) => file.path === path)
					.map(({ sha256 }) => ({ path, sha256 })),
			};
		};
		return {
			...tracked,
			bucket,
			services,
			project,
			notebook,
			client,
			base,
			registered,
			setAccess,
			remove,
			heartbeat,
			commitPrivate,
			live,
			changedPublication,
		};
	}

	it('charges shared viewers once and refuses a second notebook for a saturated client', async () => {
		const t = await setup({
			links: [{ slug: 'one' }],
			deps: { publicApps: makePublicConfig({ maxSessionsPerClient: 1 }) },
		});
		const pid = t.project.id;
		const other = await t.services.notebooks.createNotebook(
			pid,
			{ title: 'Second', description: '', code: 'import marimo' },
			ACTOR,
		);
		const { version_id } = await t.services.publicPublications.preview(pid, other.id);
		await t.services.publicPublications.publish(
			pid,
			other.id,
			{ version_id, files: [], approved_integrations: [], expected_publication_id: null },
			ACTOR,
		);
		await publishLink(t.client, pid, other.id, { slug: 'other' });
		const scan = vi.spyOn(t.client.deps.services.sessions, 'listActivePublicApps');
		for (let i = 0; i < 5; i++) await openVisit(t.client, 'one');
		const start = (ip: string) =>
			t.client.app.request('/api/public/v1/visits', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
				body: JSON.stringify({ slug: 'other' }),
			});
		expect((await start('')).status).toBe(429);
		expect((await start('192.0.2.1')).status).toBe(200);
		expect((await start('')).status).toBe(429);
		expect(scan).not.toHaveBeenCalled();
		expect(await t.live()).toHaveLength(2);
	});

	it('isolates known links from discovery exhaustion and client eviction before reads', async () => {
		const t = await setup();
		const url = '/api/public/v1/apps/one';
		expect((await t.client.app.request(url)).status).toBe(200);
		const limits = publicAppLimits(t.client.deps.publicApps!);
		while (limits.discovery.consume('lookup')) {}
		for (let i = 0; i < 4100; i++) limits.perClient.consume(String(i), 'start');
		const resolve = vi.spyOn(t.client.deps.services.deepLinks, 'resolvePublic');
		expect((await t.client.app.request('/api/public/v1/apps/unknown')).status).toBe(429);
		expect(
			(
				await t.client.app.request('/api/public/v1/visits', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ slug: 'unknown' }),
				})
			).status,
		).toBe(429);
		expect(resolve).not.toHaveBeenCalled();
		expect((await t.client.app.request(url)).status).toBe(200);
	});

	it('bounds concurrent probe work and releases the gate after completion', async () => {
		const gate = Promise.withResolvers<void>();
		const probe = vi.fn<NonNullable<ApiDeps['kernelProbe']>>(async () => {
			await gate.promise;
			return 'alive';
		});
		const t = await setup({
			links: [{ slug: 'one' }],
			deps: { kernelProbe: probe, publicApps: makePublicConfig({ maxConcurrentStarts: 1 }) },
		});
		await openVisit(t.client, 'one');
		const pending = openVisit(t.client, 'one');
		await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
		const res = await t.client.app.request('/api/public/v1/visits', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ slug: 'one' }),
		});
		expect(res.status).toBe(429);
		expect(probe).toHaveBeenCalledOnce();
		gate.resolve();
		await pending;
		await openVisit(t.client, 'one');
	});

	it('expires unconfirmed visits while a running poll or heartbeat confirms a full lease', async () => {
		const publicApps = makePublicConfig();
		publicApps.poolPolicy.heartbeatBatchMs = 0;
		const t = await setup({ links: [{ slug: 'one' }], deps: { publicApps } });
		const now = Date.now;
		const a = await openVisit(t.client, 'one');
		const b = await openVisit(t.client, 'one');
		const c = await openVisit(t.client, 'one');
		expect(await t.heartbeat(b.visit_token)).toBe(200);

		expect(
			(
				await t.client.app.request('/api/public/v1/visits/current', {
					headers: { [PUBLIC_VISIT_TOKEN_HEADER]: c.visit_token },
				})
			).status,
		).toBe(200);
		vi.spyOn(Date, 'now').mockImplementation(() => now() + 61_000);
		expect(await t.heartbeat(a.visit_token)).toBe(404);
		expect(await t.heartbeat(b.visit_token)).toBe(200);

		expect(await t.heartbeat(c.visit_token)).toBe(200);
	});

	it('replaces both aging replicas for viewers behind the same NAT', async () => {
		const publicApps = makePublicConfig({ maxLifetimeMs: Millis.minutes(30) });
		publicApps.poolPolicy.admissionWindowMs = Millis.minutes(25);
		publicApps.poolPolicy.maxVisitsPerSession = 1;
		const t = await setup({ links: [{ slug: 'one' }], deps: { publicApps } });
		for (let i = 0; i < 2; i++) await openVisit(t.client, 'one');
		expect(await t.live()).toHaveLength(2);
		vi.spyOn(Date, 'now').mockReturnValue(Date.now() + Millis.minutes(25));
		for (let i = 0; i < 2; i++) expect((await openVisit(t.client, 'one')).status).toBe('running');
		expect(await t.live()).toHaveLength(4);
	});

	it.each(['join', 'reserve', 'sweep'])(
		'adopts a rollback sandbox with an existing admission record on %s',
		async (action) => {
			const t = await setup({
				deps: {
					publicApps: makePublicConfig({
						allowProjectIntegrations: true,
						poolPolicy: {
							...makePublicConfig().poolPolicy,
							maxVisitsPerSession: action === 'reserve' ? 1 : 5,
						},
						maxConcurrentSessions: 1,
					}),
				},
			});
			await openVisit(t.client, 'one');
			const [session] = await t.live();
			const key = paths.publicAppAdmissions;
			await t.bucket.put(key, JSON.stringify({ schema_version: 1, leases: [], starts: [] }));
			if (action === 'join') await openVisit(t.client, 'one');
			if (action === 'sweep') await sweepAppPools(t.client.deps);
			if (action === 'reserve') {
				const list = vi.spyOn(t.bucket, 'list');
				const response = await t.client.app.request('/api/public/v1/visits', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ slug: 'two' }),
				});
				expect(response.status).toBe(429);
				expect(
					list.mock.calls.some(([options]) => options?.prefix === paths.publicAppPoolsPrefix),
				).toBe(false);
			}
			expect(JSON.parse(await (await t.bucket.get(key))!.text())).toMatchObject({
				leases: [{ session_id: session.session_id }],
			});
			expect(await t.live()).toHaveLength(1);
		},
	);

	it('sweeps missing sessions but holds terminal leases until sandbox reclamation', async () => {
		const t = await setup();
		await openVisit(t.client, 'one');
		const [session] = await t.live();
		const path = paths.session(t.project.id, session.session_id);
		const terminal = {
			...(await t.services.sessions.getSession(t.project.id, session.session_id)),
			status: 'terminated',
		};
		expect(terminal.sandbox_id).toBeDefined();
		await t.bucket.put(path, JSON.stringify(terminal));
		const key = paths.publicAppAdmissions;
		const read = async () => JSON.parse(await (await t.bucket.get(key))!.text());
		const record = await read();
		record.leases.push({ ...record.leases[0], session_id: createSessionId() });
		await t.bucket.put(key, JSON.stringify(record));
		const store = new PublicAdmissionStore(t.bucket);
		await store.reap(t.client.deps.publicApps!.maxLifetimeMs);
		expect((await read()).leases).toMatchObject([{ session_id: session.session_id }]);
		await t.bucket.put(
			path,
			JSON.stringify({ ...terminal, sandbox_reclaimed_at: new Date().toISOString() }),
		);
		await store.reap(t.client.deps.publicApps!.maxLifetimeMs);
		expect((await read()).leases).toEqual([]);
	});

	it('skips a corrupt unrelated public pool on first admission', async () => {
		const t = await setup();
		await t.bucket.put(paths.publicAppPool(t.project.id, createNotebookId(), 'default'), '{}');
		await openVisit(t.client, 'one');
		expect(await t.live()).toHaveLength(1);
		expect(await t.bucket.get(paths.publicAppAdmissions)).not.toBeNull();
	});

	it('accepts old tokens and four-minute pool leases without an admission record and adopts the live sandbox', async () => {
		const t = await setup({ links: [{ slug: 'one' }] });
		const { visit_token } = await openVisit(t.client, 'one');
		const store = new AppPoolStore(t.bucket, undefined, 'public');
		const now = Date.now();
		await store.mutate(t.project.id, t.notebook.id, (pool) => {
			delete pool.assignments[0].client_hash;
			pool.assignments[0].visits[0].expires_at = now + 240_000;
			return { pool, value: undefined };
		});
		await t.bucket.delete(paths.publicAppAdmissions);
		vi.spyOn(Date, 'now').mockReturnValue(now + 90_000);
		expect(
			(
				await t.client.app.request('/api/public/v1/visits/current', {
					headers: { [PUBLIC_VISIT_TOKEN_HEADER]: visit_token },
				})
			).status,
		).toBe(200);
		expect(await t.heartbeat(visit_token)).toBe(200);
		await openVisit(t.client, 'one');
		expect(await t.live()).toHaveLength(1);
		expect(JSON.parse(await (await t.bucket.get(paths.publicAppAdmissions))!.text())).toMatchObject(
			{ leases: [{ session_id: (await t.live())[0].session_id }] },
		);
	});

	it.each(['current', 'heartbeat'])(
		'returns a retryable 503 on %s session read failure',
		async (route) => {
			const t = await setup();
			const { visit_token } = await openVisit(t.client, 'one');
			vi.spyOn(t.client.deps.services.sessions, 'getSession').mockRejectedValueOnce(
				new Error('storage unavailable'),
			);
			const res = await t.client.app.request(`/api/public/v1/visits/${route}`, {
				method: route === 'current' ? 'GET' : 'POST',
				headers: { [PUBLIC_VISIT_TOKEN_HEADER]: visit_token },
			});
			expect(res.status).toBe(503);
			expect(await res.json()).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
			expect(await t.heartbeat(visit_token)).toBe(200);
		},
	);

	it('skips transient access failures, separates gauges and retires without probing direct connections', async () => {
		const gauge = vi.fn();
		const t = await setup({ deps: { metrics: { gauge, increment: vi.fn() } } });
		await openVisit(t.client, 'one');
		vi.spyOn(t.client.deps.services.projects, 'getProject').mockRejectedValueOnce(
			new Error('storage unavailable'),
		);
		await sweepAppPools(t.client.deps);
		expect(t.destroyed.size).toBe(0);
		gauge.mockClear();
		await sweepAppPools(t.client.deps);
		expect(gauge.mock.calls.filter(([name]) => name === 'app_pool.visits')).toEqual([
			['app_pool.visits', 0],
		]);
		expect(gauge).toHaveBeenCalledWith('public_app_pool.visits', 1);
		vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 361_000);
		const { instance, calls } = makeFakeSandbox({
			execResult: { success: true, stdout: '1', stderr: '' },
		});
		const attach = t.compute.connectExisting;
		vi.spyOn(t.client.deps.compute, 'connectExisting').mockImplementation((id) => ({
			...attach(id),
			exec: instance.exec,
		}));
		await sweepAppPools(t.client.deps);
		expect(t.destroyed.size).toBe(1);
		expect(calls.exec.some((cmd) => cmd.includes('/api/status/connections'))).toBe(false);
	});

	it('rejects a reused sandbox when a republish lands during the kernel probe', async () => {
		const probe = vi.fn<NonNullable<ApiDeps['kernelProbe']>>();
		const t = await setup({ deps: { kernelProbe: probe } });
		await openVisit(t.client, 'one');
		const body = await t.changedPublication();
		probe.mockImplementationOnce(async () => {
			await t.services.publicPublications.publish(t.project.id, t.notebook.id, body, ACTOR);
			return 'alive';
		});
		const response = await t.client.app.request('/api/public/v1/visits', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ slug: 'one' }),
		});
		expect(probe).toHaveBeenCalledOnce();
		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({
			success: false,
			error: { code: 'START_FAILED' },
		});
	});

	it('keeps a public pool member when only the kernel probe times out', async () => {
		const probe = vi.fn<NonNullable<ApiDeps['kernelProbe']>>().mockResolvedValue('unresponsive');
		const t = await setup({ deps: { kernelProbe: probe } });
		await openVisit(t.client, 'one');
		const [original] = await t.live();
		const invalidate = vi.spyOn(AppPoolService.prototype, 'invalidate');
		expect((await openVisit(t.client, 'one')).status).toBe('running');
		expect(probe).toHaveBeenCalledOnce();
		expect(invalidate).not.toHaveBeenCalled();
		expect((await t.live()).map((s) => s.session_id)).toEqual([original.session_id]);
	});

	it('turning one of two links off stops every public sandbox and the other link reopens', async () => {
		const t = await setup();
		const member = await expectOk(
			await t.client.request('POST', `${t.base}/sessions`, { mode: 'app', app_visit_id: 'm' }),
			'sessions.create',
		);
		const visits = [await openVisit(t.client, 'one'), await openVisit(t.client, 'two')];
		const before = await t.live();
		expect(before.map(sessionAppPoolNamespace).sort()).toEqual(['public']);

		await expectOk(await t.setAccess('one', { mode: 'inherit' }));

		expect(t.destroyed).toEqual(new Set(before.map((session) => session.sandbox_id)));
		expect(await t.live()).toEqual([]);
		for (const visit of visits) expect(await t.heartbeat(visit.visit_token)).toBe(404);

		const reopened = await openVisit(t.client, 'two');
		expect(reopened.status).toBe('running');
		const [session] = await t.live();
		expect(before.map(({ session_id }) => session_id)).not.toContain(session.session_id);

		// Repeating the request leaves visitors who reopened alone.
		await expectOk(await t.setAccess('one', { mode: 'inherit' }));
		expect(await t.heartbeat(reopened.visit_token)).toBe(200);

		expect(
			await t.services.sessions.getSession(t.project.id, SessionId.parse(member.session_id)),
		).toMatchObject({ status: 'running' });
		expect(
			(await new AppPoolStore(t.bucket).read(t.project.id, t.notebook.id))?.members,
		).toMatchObject([{ session_id: member.session_id, state: 'ready' }]);
	});

	it('stops sandboxes of the other links when making a link public', async () => {
		const t = await setup();
		const visit = await openVisit(t.client, 'one');

		await publishLink(t.client, t.project.id, t.notebook.id, { slug: 'three' });

		expect(await t.live()).toEqual([]);
		expect(await t.heartbeat(visit.visit_token)).toBe(404);
		expect((await openVisit(t.client, 'one')).status).toBe('running');
	});

	it('republishing stops every public sandbox and shares the new publication across links', async () => {
		const t = await setup();
		const visits = [await openVisit(t.client, 'one'), await openVisit(t.client, 'two')];
		const before = await t.live();
		const state = await t.services.deepLinks.publicAccessState(t.project.id, t.notebook.id);

		await expectOk(
			await t.client.request(
				'POST',
				`${t.base}/deep-links/publication`,
				await t.changedPublication(),
			),
		);

		expect(await t.services.deepLinks.publicAccessState(t.project.id, t.notebook.id)).not.toBe(
			state,
		);
		expect(t.destroyed).toEqual(new Set(before.map((session) => session.sandbox_id)));
		expect(await t.live()).toEqual([]);
		for (const visit of visits) expect(await t.heartbeat(visit.visit_token)).toBe(404);
		await openVisit(t.client, 'one');
		await openVisit(t.client, 'two');
		const reopened = await t.live();
		expect(reopened.map(sessionAppPoolNamespace)).toEqual(['public']);
	});

	it('reports a failed teardown after republishing, and repeating the request finishes it', async () => {
		const t = await setup();
		await openVisit(t.client, 'one');
		const body = await t.changedPublication();
		t.state.failDestroy = true;
		const failed = await t.client.request('POST', `${t.base}/deep-links/publication`, body);
		expect(failed.status).toBe(503);
		expect(await failed.json()).toMatchObject({ error: { code: 'TEARDOWN_INCOMPLETE' } });
		const state = await t.services.deepLinks.publicAccessState(t.project.id, t.notebook.id);
		t.state.failDestroy = false;
		await expectOk(await t.client.request('POST', `${t.base}/deep-links/publication`, body));
		expect(await t.live()).toEqual([]);
		// The retry finished teardown without publishing again.
		expect(await t.services.deepLinks.publicAccessState(t.project.id, t.notebook.id)).toBe(state);
	});

	it.each(['private', 'removed'] as const)(
		'reports a failed teardown of a link made %s, and repeating the request finishes it',
		async (change) => {
			const t = await setup();
			const { visit_token } = await openVisit(t.client, 'one');
			const [{ sandbox_id }] = await t.live();
			const request = () =>
				change === 'private' ? t.setAccess('one', { mode: 'inherit' }) : t.remove('one');

			t.state.failDestroy = true;
			for (let attempt = 0; attempt < 2; attempt++) {
				const failed = await request();
				expect(failed.status).toBe(503);
				expect(await failed.json()).toMatchObject({
					error: {
						code: 'TEARDOWN_INCOMPLETE',
						message: expect.stringContaining('Some running sessions are still stopping.'),
					},
				});
			}
			if (change === 'private')
				expect((await t.services.deepLinks.resolve('one')).access).toEqual({ mode: 'inherit' });
			else await expect(t.services.deepLinks.resolve('one')).rejects.toThrow('not found');
			expect(await t.heartbeat(visit_token)).toBe(404);
			expect(
				await new AppPoolStore(t.bucket, undefined, 'public').read(t.project.id, t.notebook.id),
			).toMatchObject({ members: [{ sandbox_id, state: 'retiring' }], assignments: [] });

			t.state.failDestroy = false;
			await expectOk(await request());
			expect(t.destroyed).toEqual(new Set([sandbox_id]));
			expect(await t.live()).toEqual([]);
		},
	);

	it('keeps retrying a failed teardown in the sweep', async () => {
		const t = await setup();
		await openVisit(t.client, 'one');
		t.state.failDestroy = true;
		await expectError(await t.setAccess('one', { mode: 'inherit' }), 503);
		await sweepAppPools(t.client.deps);
		expect(await t.live()).toHaveLength(1);

		t.state.failDestroy = false;
		await sweepAppPools(t.client.deps);
		expect(await t.live()).toEqual([]);
		expect(
			await new AppPoolStore(t.bucket, undefined, 'public').read(t.project.id, t.notebook.id),
		).toMatchObject({ members: [], assignments: [] });
	});

	it('renaming a public link stops every public sandbox', async () => {
		const t = await setup();
		const visits = [await openVisit(t.client, 'one'), await openVisit(t.client, 'two')];
		const before = await t.live();
		const old = await t.services.deepLinks.resolve('two');
		const rename = (client = t.client, slug = 'two', registration_id = t.registered.get('two')) =>
			client.request('POST', `${t.base}/deep-links/${slug}/rename`, {
				registration_id,
				new_slug: 'team/two',
			});

		const token = createTestApi({
			bucket: t.bucket,
			compute: t.compute,
			deps: {
				publicApps: makePublicConfig({ allowProjectIntegrations: true }),
				authenticator: {
					authenticate: async () => ({
						id: ACTOR,
						email: 'actor@test.local',
						credential: { kind: 'personal-access-token' },
					}),
				},
			},
		});
		await expectError(await rename(token), 403);
		expect(await t.live()).toHaveLength(1);

		t.state.failDestroy = true;
		const failed = await rename();
		expect(failed.status).toBe(503);
		expect(await failed.json()).toMatchObject({ error: { code: 'TEARDOWN_INCOMPLETE' } });
		const renamed = await t.services.deepLinks.resolve('team/two');
		expect(renamed.access.mode).toBe('public');
		expect(renamed.access.grant_id).not.toBe(old.access.grant_id);
		await expect(t.services.deepLinks.resolve('two')).rejects.toThrow('not found');

		// Repeating under the new slug only finishes the teardown.
		t.state.failDestroy = false;
		expect(
			await expectOk(
				await rename(t.client, 'team/two', renamed.registration_id),
				'deep-links.rename',
			),
		).toEqual(renamed);
		expect(t.destroyed).toEqual(new Set(before.map((session) => session.sandbox_id)));
		expect(await t.live()).toEqual([]);
		for (const visit of visits) expect(await t.heartbeat(visit.visit_token)).toBe(404);

		const gone = await t.client.app.request('/api/public/v1/visits', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ slug: 'two' }),
		});
		expect(gone.status).toBe(404);
		expect((await openVisit(t.client, 'team/two')).status).toBe('running');
		const [session] = await t.live();
		expect(sessionAppPoolNamespace(session)).toBe('public');
	});

	it.each(['notebook', 'project'] as const)(
		'reports a failed teardown after %s labels are saved, and the sweep finishes it',
		async (scope) => {
			const t = await setup({
				deps: {
					resourceSecurity: localResourceSecurity(
						['public', 'internal', 'restricted'],
						makeSubjectContext({ classification: 'restricted', compartments: ['finance'] }),
					),
					policy: { superAdmins: [`${ACTOR}@example.com`] },
				},
			});
			await openVisit(t.client, 'one');
			t.state.failDestroy = true;
			const path =
				scope === 'notebook'
					? `${t.base}/security-labels`
					: `/projects/${t.project.id}/security-labels`;
			const failed = await t.client.request('PUT', path, {
				classification: 'restricted',
				compartments: ['finance'],
			});
			expect(failed.status).toBe(503);
			expect(await failed.json()).toMatchObject({ error: { code: 'TEARDOWN_INCOMPLETE' } });
			const labels =
				scope === 'notebook'
					? (await t.services.notebooks.getNotebookMeta(t.project.id, t.notebook.id))
							.security_labels
					: (await t.services.projects.getProject(t.project.id)).security_labels;
			expect(labels).toBeDefined();

			t.state.failDestroy = false;
			await sweepAppPools(t.client.deps);
			expect(await t.live()).toEqual([]);
		},
	);

	describe.each(['notebook', 'project'] as const)('clearing %s labels', (scope) => {
		async function labeled() {
			const t = await setup({
				deps: {
					resourceSecurity: localResourceSecurity(
						['public', 'internal', 'restricted'],
						makeSubjectContext({ classification: 'restricted', compartments: ['finance'] }),
					),
					policy: { superAdmins: [`${ACTOR}@example.com`] },
				},
			});
			const path =
				scope === 'notebook'
					? `${t.base}/security-labels`
					: `/projects/${t.project.id}/security-labels`;
			const downgrade =
				scope === 'notebook' ? 'downgradeNotebookPublicLinks' : 'downgradeProjectPublicLinks';
			const visit = async () => (await t.client.app.request('/api/public/v1/apps/one')).status;
			const labels = async () =>
				scope === 'notebook'
					? (await t.services.notebooks.getNotebookMeta(t.project.id, t.notebook.id))
							.security_labels
					: (await t.services.projects.getProject(t.project.id)).security_labels;
			/** Label the resource while its public grant survives, as a storage failure can leave it. */
			const applyLabels = async () => {
				vi.spyOn(t.client.deps.services.deepLinks, downgrade).mockRejectedValueOnce(
					new Error('storage unavailable'),
				);
				const response = await t.client.request('PUT', path, {
					classification: 'restricted',
					compartments: ['finance'],
				});
				expect(response.status).toBe(500);
				expect((await t.services.deepLinks.resolve('one')).access.mode).toBe('public');
				expect(await visit()).toBe(404);
			};
			return { t, path, downgrade, visit, labels, applyLabels } as const;
		}

		it('does not restore a public grant that outlived them', async () => {
			const { t, path, visit, labels, applyLabels } = await labeled();
			await applyLabels();
			expect((await t.client.request('DELETE', path)).status).toBe(200);
			expect(await labels()).toBeUndefined();
			expect((await t.services.deepLinks.resolve('one')).access).toEqual({ mode: 'inherit' });
			expect(await visit()).toBe(404);
		});

		it('keeps them when the grant cannot be removed', async () => {
			const { t, path, downgrade, visit, labels, applyLabels } = await labeled();
			await applyLabels();
			vi.spyOn(t.client.deps.services.deepLinks, downgrade).mockRejectedValueOnce(
				new Error('storage unavailable'),
			);
			expect((await t.client.request('DELETE', path)).status).toBe(500);
			expect(await labels()).toBeDefined();
			expect(await visit()).toBe(404);
		});

		it('changes nothing for a stale If-Match', async () => {
			const { t, path, labels, applyLabels } = await labeled();
			await applyLabels();
			const response = await t.client.request('DELETE', path, undefined, { 'If-Match': '"stale"' });
			expect(response.status).toBe(412);
			expect(await labels()).toBeDefined();
			expect((await t.services.deepLinks.resolve('one')).access.mode).toBe('public');
		});

		it('leaves public links alone when there were none', async () => {
			const { t, path, visit } = await labeled();
			expect((await t.client.request('DELETE', path)).status).toBe(200);
			expect((await t.services.deepLinks.resolve('one')).access.mode).toBe('public');
			expect(await visit()).toBe(200);
		});
	});

	it('a session starting during the change never becomes usable', async () => {
		const t = await setup();
		const gate = Promise.withResolvers<void>();
		t.state.exposeGate = gate.promise;
		const starting = t.client.app.request('/api/public/v1/visits', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ slug: 'one' }),
		});
		await vi.waitFor(async () => expect(await t.live()).toHaveLength(1));
		const [{ session_id, sandbox_id }] = await t.live();
		const waiting = await openVisit(t.client, 'one');
		expect(waiting.status).toBe('starting');

		// The start may still create its sandbox, so the change cannot confirm it stopped.
		await expectError(await t.setAccess('two', { mode: 'inherit' }), 503);
		await expectError(await t.setAccess('two', { mode: 'inherit' }), 503);

		t.state.exposeGate = undefined;
		const reopened = await openVisit(t.client, 'one');
		expect(reopened.status).toBe('running');

		gate.resolve();
		expect((await starting).ok).toBe(false);
		const poll = await t.client.app.request('/api/public/v1/visits/current', {
			headers: { [PUBLIC_VISIT_TOKEN_HEADER]: waiting.visit_token },
		});
		expect(poll.status).toBe(404);
		expect(t.destroyed).toEqual(new Set([sandbox_id]));
		await expectOk(await t.setAccess('two', { mode: 'inherit' }));
		expect(await t.services.sessions.getSession(t.project.id, session_id)).toMatchObject({
			status: 'terminated',
			sandbox_reclaimed_at: expect.any(String),
		});
		expect(await t.heartbeat(reopened.visit_token)).toBe(200);
	});

	it('a start whose record follows the change unwinds before provisioning', async () => {
		const t = await setup();
		t.state.exposeGate = new Promise(() => {});
		const sessions = t.client.deps.services.sessions;
		const create = sessions.createSessionWithEtag.bind(sessions);
		vi.spyOn(sessions, 'createSessionWithEtag').mockImplementationOnce(async (...args) => {
			// No record exists yet, so this change finds nothing to wait for.
			await expectOk(await t.setAccess('two', { mode: 'inherit' }));
			return create(...args);
		});
		const started = await t.client.app.request('/api/public/v1/visits', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ slug: 'one' }),
		});
		expect(started.ok).toBe(false);
		expect(await t.live()).toEqual([]);
	});

	it('a heartbeat does not renew a session the change has not fenced yet', async () => {
		const t = await setup();
		const visit = await openVisit(t.client, 'one');
		expect(visit.status).toBe('running');
		await t.commitPrivate('two');
		expect(await t.heartbeat(visit.visit_token)).toBe(404);
	});

	it('a poll does not keep a visitor waiting on a start the change has not fenced yet', async () => {
		const t = await setup();
		t.state.exposeGate = new Promise(() => {});
		void t.client.app.request('/api/public/v1/visits', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ slug: 'one' }),
		});
		await vi.waitFor(async () => expect(await t.live()).toHaveLength(1));
		const waiting = await openVisit(t.client, 'one');
		expect(waiting.status).toBe('starting');
		await t.commitPrivate('two');
		const poll = await t.client.app.request('/api/public/v1/visits/current', {
			headers: { [PUBLIC_VISIT_TOKEN_HEADER]: waiting.visit_token },
		});
		expect(poll.status).toBe(404);
	});

	it('a poll that outlasts the change does not hand out the session', async () => {
		const t = await setup();
		const gate = Promise.withResolvers<void>();
		t.state.exposeGate = gate.promise;
		const starting = t.client.app.request('/api/public/v1/visits', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ slug: 'one' }),
		});
		await vi.waitFor(async () => expect(await t.live()).toHaveLength(1));
		const waiting = await openVisit(t.client, 'one');
		const recheck = Promise.withResolvers<void>();
		const getProject = t.client.deps.services.projects.getProject.bind(
			t.client.deps.services.projects,
		);
		const polling = t.client.app.request('/api/public/v1/visits/current?wait=20', {
			headers: { [PUBLIC_VISIT_TOKEN_HEADER]: waiting.visit_token },
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		// The hub stops after committing the change, with the start past its running mark.
		vi.spyOn(t.client.deps.services.projects, 'getProject').mockImplementation(async (...args) => {
			await recheck.promise;
			return getProject(...args);
		});
		await t.commitPrivate('one');
		gate.resolve();
		expect((await polling).status).toBe(404);
		recheck.resolve();
		expect((await starting).ok).toBe(false);
	});

	it('a poll over the waiter cap answers at once', async () => {
		const sleep = vi.fn(
			(_ms: number, signal?: AbortSignal) =>
				new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve())),
		);
		const t = await setup({ sleep });
		t.state.exposeGate = new Promise(() => {});
		void t.client.app.request('/api/public/v1/visits', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ slug: 'one' }),
		});
		await vi.waitFor(async () => expect(await t.live()).toHaveLength(1));
		const waiting = await openVisit(t.client, 'one');
		expect(waiting.status).toBe('starting');
		const poll = (signal?: AbortSignal) =>
			t.client.app.request('/api/public/v1/visits/current?wait=20', {
				headers: { [PUBLIC_VISIT_TOKEN_HEADER]: waiting.visit_token },
				signal,
			});

		const controller = new AbortController();
		const held = Array.from({ length: MAX_CONCURRENT_WAITERS }, async () =>
			poll(controller.signal),
		);
		await vi.waitFor(() => expect(sleep).toHaveBeenCalledTimes(MAX_CONCURRENT_WAITERS));
		const overflow = await expectOk(await poll(), PublicAppVisitSchema.parse);
		expect(overflow.status).toBe('starting');
		expect(sleep).toHaveBeenCalledTimes(MAX_CONCURRENT_WAITERS);

		controller.abort();
		await Promise.allSettled(held);
		expect(publicAppLimits(t.client.deps.publicApps!).waiters.active).toBe(0);
	});

	it.each(['private', 'removed', 'other link private'] as const)(
		'the sweep retires a superseded session when the hub stopped after committing: %s',
		async (change) => {
			const t = await setup();
			await openVisit(t.client, 'one');
			const [{ sandbox_id }] = await t.live();
			if (change === 'removed')
				await t.services.deepLinks.release(
					'one',
					{ kind: 'app', project_id: t.project.id, notebook_id: t.notebook.id },
					t.registered.get('one')!,
				);
			else await t.commitPrivate(change === 'private' ? 'one' : 'two');

			await sweepAppPools(
				createTestApi({
					bucket: t.bucket,
					compute: t.compute,
					deps: { publicApps: t.client.deps.publicApps },
				}).deps,
			);
			expect(t.destroyed).toEqual(new Set([sandbox_id]));
			expect(await t.live()).toEqual([]);
		},
	);

	it('the sweep retires a superseded session whose start never finished, and keeps current ones', async () => {
		const t = await setup();
		await openVisit(t.client, 'one');
		const [old] = await t.live();
		const store = new AppPoolStore(t.bucket, undefined, 'public');
		await store.mutate(t.project.id, t.notebook.id, (pool) => {
			pool.members[0].state = 'starting';
			return { pool, value: undefined };
		});
		await sweepAppPools(t.client.deps);
		expect(t.destroyed.size).toBe(0);

		await t.commitPrivate('two');
		await sweepAppPools(t.client.deps);
		expect(t.destroyed).toEqual(new Set([old.sandbox_id]));

		const reopened = await openVisit(t.client, 'one');
		await sweepAppPools(t.client.deps);
		expect(await t.heartbeat(reopened.visit_token)).toBe(200);
	});

	it('does not reopen on a superseded session before the sweep reaches it', async () => {
		const t = await setup();
		await openVisit(t.client, 'one');
		const [old] = await t.live();
		await t.commitPrivate('two');
		const refused = await t.client.app.request('/api/public/v1/visits', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ slug: 'one' }),
		});
		expect(refused.status).toBe(503);
		expect((await openVisit(t.client, 'one')).status).toBe('running');
		const pool = await new AppPoolStore(t.bucket, undefined, 'public').read(
			t.project.id,
			t.notebook.id,
		);
		expect(pool?.assignments.map((item) => item.session_id)).not.toContain(old.session_id);
	});
});

describe('Publication integration approval', () => {
	async function setup() {
		const t = await setupProjectAndNotebook();
		const {
			bucket,
			project: { id: pid },
			notebook: { id: nid },
		} = t;
		const options = { bucket, registry: defaultRegistry() };
		const integrations = new ProjectIntegrationsStore(options);
		const script = (name: string) => ({
			name,
			kind: 'startup_script',
			config: { script: `echo ${name}` },
		});
		const original = await integrations.create(pid, script('original'), ACTOR);
		await new OrgIntegrationsStore(options).create(script('organization'), ACTOR);
		const publicApps = makePublicConfig({ allowProjectIntegrations: true });
		publicApps.poolPolicy.maxVisitsPerSession = 1;
		publicApps.maxSessionsPerClientPerNotebook = 5;
		publicApps.poolPolicy.maxSessionsPerVersion = 5;
		const compute = makeFakeCompute();
		const client = createTestApi({ bucket, compute, deps: { publicApps, integrations } });
		const base = `/projects/${pid}/notebooks/${nid}/deep-links`;
		const preview = async () =>
			expectOk(await client.request('GET', `${base}/publish-preview`), 'deep-links.publishPreview');
		const review = await preview();
		const body = {
			version_id: review.version_id,
			files: [],
			expected_publication_id: review.publication!.publication_id,
			approved_integrations: review.integrations,
		};
		const publish = () => client.request('POST', `${base}/publication`, body);
		const start = (slug = 'demo') =>
			client.app.request('/api/public/v1/visits', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ slug }),
			});
		const live = () => t.services.sessions.listActivePublicApps();
		const heartbeat = async (token: string) =>
			client.app.request('/api/public/v1/visits/heartbeat', {
				method: 'POST',
				headers: { [PUBLIC_VISIT_TOKEN_HEADER]: token },
			});
		const add = () => integrations.create(pid, script('later'), ACTOR);
		await publishLink(client, pid, nid, { slug: 'demo' });
		return {
			...t,
			pid,
			nid,
			base,
			compute,
			client,
			integrations,
			publicApps,
			original,
			body,
			publish,
			start,
			live,
			heartbeat,
			add,
		};
	}

	async function legacyRecords() {
		const t = await setup();
		const { bucket, services, pid, nid, client } = t;
		await publishLink(client, pid, nid, { slug: 'plain' });
		const plain = await openVisit(client, 'plain');
		const integrated = await openVisit(client, 'demo');
		const link = await services.deepLinks.resolvePublic('demo');
		await bucket.put(
			paths.deepLink('demo'),
			JSON.stringify({ ...link, access: { ...link.access, allow_project_integrations: true } }),
		);
		const publication = await services.publicPublications.current(pid, nid);
		const manifest = paths
			.project(pid)
			.notebook(nid)
			.publicPublicationRecord(publication!.publication_id).manifest;
		await bucket.put(
			manifest,
			JSON.stringify({ ...publication, approved_integrations: undefined }),
		);
		// Phase 2 used the same grant hash, but stored opted-in visits in a separate pool.
		const pool = await new AppPoolStore(bucket, undefined, 'public').read(pid, nid);
		assert(pool);
		const [first, second] = pool.members;
		const session = await services.sessions.getSession(pid, second.session_id);
		await bucket.put(
			paths.session(pid, second.session_id),
			JSON.stringify({
				...session,
				allow_project_integrations: true,
				integrations: [
					{ id: t.original.id, kind: t.original.kind, name: t.original.name, version: 1 },
				],
			}),
		);
		for (const member of [first, second]) {
			await bucket.put(
				paths.publicAppPool(pid, nid, member === first ? 'default' : 'integrations'),
				JSON.stringify({
					...pool,
					members: [member],
					assignments: pool.assignments.filter((entry) => entry.session_id === member.session_id),
				}),
			);
		}
		await bucket.put(
			paths.publicAppAdmissions,
			JSON.stringify({ schema_version: 1, leases: [], starts: [] }),
		);
		return { ...t, integrated, plain, manifest };
	}

	it('serves Phase 2 visits in both pools and snapshots legacy consent once without changing the slug or manifest', async () => {
		const t = await legacyRecords();
		const { bucket, pid, nid, services, client } = t;
		const manifestBefore = await bucket.get(t.manifest);
		const grantBefore = await bucket.get(paths.deepLink('demo'));
		const render = vi.spyOn(t.integrations, 'resolveForSession');
		await Promise.all([
			t.heartbeat(t.integrated.visit_token).then((r) => expect(r.status).toBe(200)),
			openVisit(client, 'demo'),
		]);
		expect(render).toHaveBeenCalledWith(
			pid,
			expect.objectContaining({ scope: 'project-only', allowedIds: [t.original.id] }),
		);
		expect(render.mock.calls[0][1].resolveFederatedCredentials).toBeUndefined();
		await t.add();
		await openVisit(client, 'demo');
		await sweepAppPools(client.deps);
		expect((await t.heartbeat(t.plain.visit_token)).status).toBe(200);
		expect((await t.heartbeat(t.integrated.visit_token)).status).toBe(200);
		const current = await services.publicPublications.current(pid, nid);
		expect(current?.approved_integrations).toEqual(t.body.approved_integrations);
		expect((await bucket.get(t.manifest))?.etag).toBe(manifestBefore?.etag);
		expect((await bucket.get(paths.deepLink('demo')))?.etag).toBe(grantBefore?.etag);
		const sessions = await t.live();
		expect(sessions.map(sessionAppPoolNamespace).sort()).toEqual([
			'public',
			'public',
			'public',
			'public-integrations',
		]);
		const launched = sessions.filter((session) =>
			session.public_access_state?.startsWith('integrated:'),
		);
		expect(launched).toHaveLength(2);
		for (const session of launched)
			expect(session.integrations?.map((pin) => pin.id)).toEqual([t.original.id]);
		expect(
			JSON.parse(await (await bucket.get(paths.publicAppAdmissions))!.text()).leases,
		).toHaveLength(4);
	});

	it.each(['converted', 'reviewed'])(
		'restores %s approvals after a temporary gate closure',
		async (kind) => {
			const t = kind === 'converted' ? await legacyRecords() : await setup();
			if (kind === 'reviewed') await expectOk(await t.publish());
			await openVisit(t.client, 'demo');
			const key = paths.project(t.pid).notebook(t.nid).publicPublication;
			const before = await t.bucket.get(key);
			t.publicApps.allowProjectIntegrations = false;
			expect((await t.start()).status).toBe(503);
			await sweepAppPools(t.client.deps);
			expect((await t.bucket.get(key))?.etag).toBe(before?.etag);
			t.publicApps.allowProjectIntegrations = true;
			await t.add();
			await openVisit(t.client, 'demo');
			expect(
				(await t.live())
					.find((s) => s.public_access_state?.startsWith('integrated:'))
					?.integrations?.map((pin) => pin.id),
			).toEqual([t.original.id]);
		},
	);

	it.each(['migration', 'lazy read'])(
		'converts with the gate off via %s and restores only the snapshot',
		async (via) => {
			const t = await legacyRecords();
			t.publicApps.allowProjectIntegrations = false;
			if (via === 'migration') {
				const { migrations } = createServices(t.bucket, undefined, {
					publicIntegrationMigration: { enabled: false, integrations: t.integrations },
				});
				for (let i = 0; i < 10 && !migrations.isComplete('public-integration-approvals-v1'); i++)
					await migrations.tick();
				expect(migrations.isComplete('public-integration-approvals-v1')).toBe(true);
				await t.add();
			}
			const info = await t.client.app.request('/api/public/v1/apps/demo');
			expect(info.status).toBe(503);
			expect(await info.text()).toContain('review the published integrations');
			await sweepAppPools(t.client.deps);
			expect((await t.heartbeat(t.plain.visit_token)).status).toBe(200);
			if (via === 'lazy read') await t.add();
			t.publicApps.allowProjectIntegrations = true;
			await openVisit(t.client, 'demo');
			expect(
				(await t.live())
					.find((s) => s.public_access_state?.startsWith('integrated:'))
					?.integrations?.map((pin) => pin.id),
			).toEqual([t.original.id]);
			const head = await t.bucket.get(paths.project(t.pid).notebook(t.nid).publicPublication);
			expect(JSON.parse(await head!.text())).not.toHaveProperty('integrations_blocked');
		},
	);

	it.each(['gate off', 'deleted integration'])(
		'keeps reissued grants blocked with %s',
		async (reason) => {
			const t = await legacyRecords();
			if (reason === 'gate off') t.publicApps.allowProjectIntegrations = false;
			else {
				await t.heartbeat(t.integrated.visit_token);
				await t.integrations.delete(t.pid, t.original.id);
			}
			expect((await t.start()).status).toBe(503);
			const link = await t.services.deepLinks.resolvePublic('demo');
			for (const mode of ['inherit', 'public']) {
				await expectOk(
					await t.client.request('PATCH', `${t.base}/demo`, {
						registration_id: link.registration_id,
						access: { mode },
						expected_grant_id: mode === 'inherit' ? link.access.grant_id : null,
					}),
				);
			}
			const result = await t.start();
			expect(result.status).toBe(503);
			expect(await result.text()).toContain('review the published integrations');
			expect(
				(await t.services.deepLinks.resolvePublic('demo')).access.allow_project_integrations,
			).toBe(true);
		},
	);

	async function idleLegacyLink() {
		const t = await setup();
		const { bucket, services, pid, nid } = t;
		const link = await services.deepLinks.resolvePublic('demo');
		await bucket.put(
			paths.deepLink('demo'),
			JSON.stringify({ ...link, access: { ...link.access, allow_project_integrations: true } }),
		);
		const publication = await services.publicPublications.current(pid, nid);
		await bucket.put(
			paths.project(pid).notebook(nid).publicPublicationRecord(publication!.publication_id)
				.manifest,
			JSON.stringify({ ...publication, approved_integrations: undefined }),
		);
		expect(await t.live()).toEqual([]);
		return t;
	}

	it('fences rotation of an idle legacy link after migration', async () => {
		const t = await idleLegacyLink();
		vi.spyOn(t.client.deps.services.migrations, 'isComplete').mockReturnValue(true);
		await expectOk(
			await t.client.request('PATCH', `/projects/${t.pid}/integrations/${t.original.id}`, {
				config: { script: 'echo rotated' },
			}),
		);
		expect((await t.start()).status).toBe(503);
	});

	it('allows integration changes when a concurrent publication replaces a legacy head', async () => {
		const t = await legacyRecords();
		const { publicPublications } = t.client.deps.services;
		const stale = await publicPublications.active(t.pid, t.nid);
		await expectOk(await t.publish());
		vi.spyOn(publicPublications, 'active').mockResolvedValueOnce(stale);
		await expectOk(
			await t.client.request('PATCH', `/projects/${t.pid}/integrations/${t.original.id}`, {
				enabled: false,
			}),
		);
	});

	it.each([
		'migration',
		'create',
		'copy',
		'rollback create',
		'rollback copy',
		'rollback enable',
		'rollback reconcile',
	])('freezes idle legacy links before an addition via %s', async (via) => {
		const t = await idleLegacyLink();
		const { bucket, pid } = t;
		if (via.startsWith('rollback')) {
			vi.spyOn(t.client.deps.services.migrations, 'isComplete').mockReturnValue(true);
		}
		if (via === 'rollback enable' || via === 'rollback reconcile') {
			const later = await t.add();
			const disabled = await t.integrations.update(pid, later.id, { enabled: false }, ACTOR);
			const path = `/projects/${pid}/integrations`;
			const response =
				via === 'rollback enable'
					? await t.client.request('PATCH', `${path}/${later.id}`, { enabled: true })
					: await t.client.request('POST', `${path}/reconcile/apply`, {
							desired: {
								mode: 'upsert',
								kind: later.kind,
								name: later.name,
								config: { script: 'echo later' },
							},
							expected: { state: 'existing', id: later.id, revision: disabled.updated_at },
						});
			expect(response.status).toBe(200);
		} else if (via === 'copy' || via === 'rollback copy') {
			const response = await t.client.request('POST', `/projects/${pid}/integrations/copy`, {
				source_project_id: pid,
				source_integration_id: t.original.id,
				name: 'copied',
			});
			expect(response.status).toBe(201);
		} else if (via === 'migration') {
			const { migrations } = createServices(bucket, undefined, {
				publicIntegrationMigration: { enabled: true, integrations: t.integrations },
			});
			for (let i = 0; i < 10 && !migrations.isComplete('public-integration-approvals-v1'); i++)
				await migrations.tick();
			expect(migrations.isComplete('public-integration-approvals-v1')).toBe(true);
			await t.add();
		} else {
			expect(
				(
					await t.client.request('POST', `/projects/${pid}/integrations`, {
						kind: 'startup_script',
						name: 'later',
						config: { script: 'echo later' },
					})
				).status,
			).toBe(201);
		}
		await openVisit(t.client, 'demo');
		expect((await t.live())[0].integrations?.map((pin) => pin.id)).toEqual([t.original.id]);
	});

	it('checks converted approvals without listing integrations or rewriting the head', async () => {
		const t = await legacyRecords();
		const resolve = () => t.client.app.request('/api/public/v1/apps/demo');
		expect((await resolve()).status).toBe(200);
		const list = vi.spyOn(t.integrations, 'list');
		const put = vi.spyOn(t.bucket, 'put');
		expect((await resolve()).status).toBe(200);
		expect(list).not.toHaveBeenCalled();
		expect(put.mock.calls.map(([key]) => key)).not.toContain(
			paths.project(t.pid).notebook(t.nid).publicPublication,
		);
	});

	it('preserves rollback hints across publication, grant issuance and rename', async () => {
		const t = await setup();
		await expectOk(await t.publish());
		const hint = async (slug: string) =>
			(await t.services.deepLinks.resolvePublic(slug)).access.allow_project_integrations;
		expect(await hint('demo')).toBe(true);
		const second = await publishLink(t.client, t.pid, t.nid, { slug: 'second' });
		expect(await hint('second')).toBe(true);
		await expectOk(
			await t.client.request('POST', `${t.base}/second/rename`, {
				registration_id: second.registration_id,
				new_slug: 'renamed',
			}),
		);
		expect(await hint('renamed')).toBe(true);
	});

	it('honours rollback grants without broadening the original snapshot', async () => {
		const t = await legacyRecords();
		await t.heartbeat(t.integrated.visit_token);
		await t.add();
		const link = await t.services.deepLinks.resolvePublic('demo');
		for (const enabled of [false, true]) {
			await t.bucket.put(
				paths.deepLink('demo'),
				JSON.stringify({
					...link,
					access: {
						...link.access,
						grant_id: enabled ? '01ARZ3NDEKTSV4RRFFQ69G5FAX' : '01ARZ3NDEKTSV4RRFFQ69G5FAY',
						allow_project_integrations: enabled,
					},
				}),
			);
			const before = new Set((await t.live()).map((s) => s.session_id));
			await openVisit(t.client, 'demo');
			const session = (await t.live()).find((s) => !before.has(s.session_id));
			assert(session);
			expect(session.integrations?.map((pin) => pin.id) ?? []).toEqual(
				enabled ? [t.original.id] : [],
			);
		}
	});

	it.each(['empty', 'subset', 'wrong version'])(
		'checks pre-cutover pins mid-visit (%s)',
		async (scenario) => {
			const t = await legacyRecords();
			const legacy = (await t.live()).find((s) => s.allow_project_integrations)!;
			if (scenario === 'subset') await t.add();
			else {
				if (scenario === 'empty') await t.integrations.delete(t.pid, t.original.id);
				await t.bucket.put(
					paths.session(t.pid, legacy.session_id),
					JSON.stringify({
						...legacy,
						integrations:
							scenario === 'empty'
								? []
								: legacy.integrations?.map((pin) => ({ ...pin, version: 2 })),
					}),
				);
			}
			const response = await t.heartbeat(t.integrated.visit_token);
			if (scenario === 'wrong version') expect(response.status).not.toBe(200);
			else {
				expect(response.status).toBe(200);
				await sweepAppPools(t.client.deps);
				expect((await t.heartbeat(t.integrated.visit_token)).status).toBe(200);
			}
		},
	);

	it.each(['edit', 'disable', 'delete', 'reconcile'])(
		'retires approved sessions on %s and refuses stale approvals',
		async (change) => {
			const t = await setup();
			expect(t.body.approved_integrations.map((entry) => entry.id)).toEqual([t.original.id]);
			await expectOk(await t.publish());
			await t.add();
			await openVisit(t.client, 'demo');
			expect((await t.live())[0].integrations?.map((entry) => entry.id)).toEqual([t.original.id]);
			const path = `/projects/${t.pid}/integrations/${t.original.id}`;
			const response =
				change === 'reconcile'
					? await t.client.request('POST', `/projects/${t.pid}/integrations/reconcile/apply`, {
							desired: {
								mode: 'upsert',
								kind: t.original.kind,
								name: t.original.name,
								config: { script: 'echo updated' },
							},
							expected: { state: 'existing', id: t.original.id, revision: t.original.updated_at },
						})
					: change === 'delete'
						? await t.client.request('DELETE', path)
						: await t.client.request(
								'PATCH',
								path,
								change === 'disable' ? { enabled: false } : { config: { script: 'echo changed' } },
							);
			expect(response.status).toBe(200);
			expect(await t.live()).toHaveLength(0);
			expect((await t.start()).status).toBe(503);
			expect((await t.publish()).status).toBe(409);
		},
	);

	it('binds a legacy head first encountered during retirement and rejects stale pins', async () => {
		const t = await legacyRecords();
		await t.integrations.update(
			t.pid,
			t.original.id,
			{ config: { script: 'echo rotated' } },
			ACTOR,
		);
		await retirePublicApps(t.client.deps, t.pid, { integrationId: t.original.id });
		expect(await t.live()).toHaveLength(1);
		expect((await t.heartbeat(t.plain.visit_token)).status).toBe(200);
	});

	it.each(['rotate', 'delete', 'disable'])(
		'retires a rollback session immediately on %s',
		async (change) => {
			const t = await legacyRecords();
			vi.spyOn(t.client.deps.services.migrations, 'isComplete').mockReturnValue(true);
			const path = `/projects/${t.pid}/integrations/${t.original.id}`;
			const response =
				change === 'delete'
					? await t.client.request('DELETE', path)
					: await t.client.request(
							'PATCH',
							path,
							change === 'disable' ? { enabled: false } : { config: { script: 'echo rotated' } },
						);
			expect(response.status).toBe(200);
			expect(
				(await t.live()).map((session) => session.allow_project_integrations ?? false),
			).toEqual([false]);
			expect((await t.heartbeat(t.plain.visit_token)).status).toBe(200);
			expect((await t.start()).status).toBe(503);
		},
	);

	it('fences a rotation that arrives before the first visitor after cutover', async () => {
		const t = await legacyRecords();
		await expectOk(
			await t.client.request('PATCH', `/projects/${t.pid}/integrations/${t.original.id}`, {
				config: { script: 'echo rotated' },
			}),
		);
		expect((await t.heartbeat(t.plain.visit_token)).status).toBe(200);
		expect(await t.live()).toHaveLength(1);
		expect((await t.start()).status).toBe(503);
	});

	it('does not boot when an approved integration cannot render', async () => {
		const t = await setup();
		await expectOk(await t.publish());
		const boot = vi.spyOn(t.compute, 'create');
		vi.spyOn(t.integrations, 'resolveForSession').mockResolvedValue(undefined);
		expect((await t.start()).status).toBe(503);
		expect(boot).not.toHaveBeenCalled();
		expect(await t.live()).toHaveLength(0);
	});

	it('rejects org approvals and leaves visitors connected when an unrelated integration changes', async () => {
		const t = await setup();
		const org = (await t.integrations.list(t.pid)).find((entry) => entry.scope === 'org')!;
		const forged = { id: org.id, name: org.name, kind: org.kind, revision: org.updated_at };
		await expectError(
			await t.client.request('POST', `${t.base}/publication`, {
				...t.body,
				approved_integrations: [forged],
			}),
			409,
		);
		await expectOk(await t.publish());
		const visit = await openVisit(t.client, 'demo');
		const other = await t.add();
		await expectOk(
			await t.client.request('PATCH', `/projects/${t.pid}/integrations/${other.id}`, {
				enabled: false,
			}),
		);
		expect((await t.heartbeat(visit.visit_token)).status).toBe(200);
	});

	it('rejects stale and missing grants, disabled approval and unknown revisions', async () => {
		const t = await setup();
		const link = await t.services.deepLinks.resolvePublic('demo');
		const access = { registration_id: link.registration_id, access: { mode: 'public' } };
		expect((await t.client.request('PATCH', `${t.base}/demo`, access)).status).toBe(422);
		expect(
			(await t.client.request('PATCH', `${t.base}/demo`, { ...access, expected_grant_id: null }))
				.status,
		).toBe(409);
		t.publicApps.allowProjectIntegrations = false;
		expect((await t.publish()).status).toBe(409);
		t.publicApps.allowProjectIntegrations = true;
		t.body.approved_integrations[0].revision = 'stale';
		expect((await t.publish()).status).toBe(409);
	});

	it('retires public sandboxes when a rename fails after releasing the old grant', async () => {
		const t = await setup();
		await openVisit(t.client, 'demo');
		const { services } = t.client.deps;
		expect(await services.sessions.listActivePublicApps()).toHaveLength(1);
		const { registration_id } = await services.deepLinks.resolvePublic('demo');
		vi.spyOn(PublicPublicationService.prototype, 'transferLegacyGrant').mockRejectedValueOnce(
			new Error('storage unavailable'),
		);
		const response = await t.client.request('POST', `${t.base}/demo/rename`, {
			new_slug: 'renamed',
			registration_id,
		});
		expect(response.status).toBe(500);
		expect(await services.sessions.listActivePublicApps()).toHaveLength(0);
	});

	it('keeps a pending public start when a rename is refused before any change', async () => {
		const t = await setup();
		const { services, bucket } = t.client.deps;
		await expectOk(
			await t.client.request('POST', t.base, { slug: 'taken' }),
			'deep-links.register',
		);
		await openVisit(t.client, 'demo');
		const pool = async () =>
			(await bucket.get(`_system/public-app-pools/${t.pid}/${t.nid}.json`))!.text();
		// Without its session record, the member looks like a start that has only reserved its place.
		vi.spyOn(services.sessions, 'getSession').mockRejectedValue(new NotFoundError('Session'));
		const before = await pool();
		const { registration_id } = await services.deepLinks.resolvePublic('demo');
		const response = await t.client.request('POST', `${t.base}/demo/rename`, {
			new_slug: 'taken',
			registration_id,
		});
		expect(response.status).toBe(409);
		expect(await pool()).toBe(before);
	});

	it('makes the new link private when the label check fails after a rename', async () => {
		const t = await setup();
		await openVisit(t.client, 'demo');
		const { services } = t.client.deps;
		const { registration_id } = await services.deepLinks.resolvePublic('demo');
		const rename = services.deepLinks.rename.bind(services.deepLinks);
		vi.spyOn(services.deepLinks, 'rename').mockImplementationOnce(async (...args) => {
			const link = await rename(...args);
			vi.spyOn(services.notebooks, 'getNotebookMeta').mockRejectedValueOnce(
				new Error('storage unavailable'),
			);
			return link;
		});
		const response = await t.client.request('POST', `${t.base}/demo/rename`, {
			new_slug: 'renamed',
			registration_id,
		});
		expect(response.status).toBe(500);
		expect((await services.deepLinks.resolve('renamed')).access).toEqual({ mode: 'inherit' });
		expect(await services.sessions.listActivePublicApps()).toHaveLength(0);
	});

	it.each([
		{ slug: 'late', before: 'private', after: 'inherit' },
		{ slug: 'demo', before: 'public', after: 'public' },
	])(
		'leaves a $before link as it was when the label check fails during enable',
		async ({ slug, after }) => {
			const t = await setup();
			const { services } = t.client.deps;
			if (slug === 'late')
				await expectOk(await t.client.request('POST', t.base, { slug }), 'deep-links.register');
			const link = await services.deepLinks.resolve(slug);
			const setAccess = services.deepLinks.setAccess.bind(services.deepLinks);
			vi.spyOn(services.deepLinks, 'setAccess').mockImplementationOnce(async (...args) => {
				const result = await setAccess(...args);
				vi.spyOn(services.notebooks, 'getNotebookMeta').mockRejectedValueOnce(
					new Error('storage unavailable'),
				);
				return result;
			});
			const response = await t.client.request('PATCH', `${t.base}/${slug}`, {
				registration_id: link.registration_id,
				expected_grant_id: link.access.grant_id ?? null,
				access: { mode: 'public' },
			});
			expect(response.status).toBe(500);
			expect((await services.deepLinks.resolve(slug)).access.mode).toBe(after);
		},
	);

	it.each(['enable', 'rename'])(
		'revokes a public grant when labels are applied during %s',
		async (operation) => {
			const t = await setup();
			const { services } = t.client.deps;
			const registered = await expectOk(
				await t.client.request('POST', t.base, { slug: 'late' }),
				'deep-links.register',
			);
			const source =
				operation === 'rename' ? await services.deepLinks.resolvePublic('demo') : registered;
			const method = operation === 'rename' ? 'rename' : 'setAccess';
			const original = services.deepLinks[method].bind(services.deepLinks) as (
				...args: unknown[]
			) => Promise<never>;
			vi.spyOn(services.deepLinks, method).mockImplementationOnce(async (...args: unknown[]) => {
				const meta = await services.notebooks.getNotebookMeta(t.pid, t.nid);
				await services.notebooks.setSecurityLabels(
					t.pid,
					t.nid,
					{ classification: 'restricted', compartments: [] },
					ACTOR,
					meta.updated_at,
				);
				return original(...args);
			});
			const response =
				operation === 'rename'
					? await t.client.request('POST', `${t.base}/demo/rename`, {
							new_slug: 'moved',
							registration_id: source.registration_id,
						})
					: await t.client.request('PATCH', `${t.base}/late`, {
							registration_id: source.registration_id,
							expected_grant_id: null,
							access: { mode: 'public' },
						});
			expect(response.status).toBe(409);
			const slug = operation === 'rename' ? 'moved' : 'late';
			expect((await services.deepLinks.resolve(slug)).access).toEqual({ mode: 'inherit' });
		},
	);

	it('skips teardown on private rename and release', async () => {
		const t = await setup();
		await openVisit(t.client, 'demo');
		const registered = await expectOk(
			await t.client.request('POST', t.base, { slug: 'private' }),
			'deep-links.register',
		);
		const read = vi.spyOn(t.client.deps.services.deepLinks, 'publicAccessState');
		const renamed = await expectOk(
			await t.client.request('POST', `${t.base}/private/rename`, {
				new_slug: 'other',
				registration_id: registered.registration_id,
			}),
			'deep-links.rename',
		);
		await expectOk(
			await t.client.request(
				'DELETE',
				`${t.base}/other?registration_id=${renamed.registration_id}`,
			),
		);
		expect(read).not.toHaveBeenCalled();
	});
});

describe('Public publications', () => {
	async function setup() {
		const bucket = await createInitializedBucket();
		const services = createServices(bucket);
		const project = await services.projects.createProject({ name: 'Pub', description: '' }, ACTOR);
		const notebook = await services.notebooks.createNotebook(
			project.id,
			{ title: 'Dash', description: '', code: 'import marimo\nimport helpers\n' },
			ACTOR,
		);
		const nb = paths.project(project.id).notebook(notebook.id);
		const encoder = new TextEncoder();
		await bucket.put(nb.workspaceFile('helpers.py'), encoder.encode('from lib import util\n'));
		await bucket.put(nb.workspaceFile('lib/util.py'), encoder.encode('X = 1\n'));
		await bucket.put(nb.workspaceFile('data.csv'), encoder.encode('a,b\n'));
		await bucket.put(nb.workspaceFile('.env'), encoder.encode('SECRET=1\n'));
		await bucket.put(nb.workspaceFile('__pycache__/helpers.pyc'), encoder.encode('x'));
		const client = createTestApi({ bucket, deps: { publicApps: makePublicConfig() } });
		const base = `/projects/${project.id}/notebooks/${notebook.id}/deep-links`;
		return { bucket, services, project, notebook, nb, client, base };
	}

	it('correlates a damaged publication with the failed publish request', async () => {
		const { bucket, client, base, nb } = await setup();
		const preview = await expectOk(
			await client.request('GET', `${base}/publish-preview`),
			'deep-links.publishPreview',
		);
		await bucket.put(nb.publicPublication, '{}');
		const logs = captureLogEvents('request_error');
		const response = await client.request('POST', `${base}/publication`, {
			version_id: preview.version_id,
			approved_integrations: [],
			expected_publication_id: null,
			files: [],
		});
		expect((await expectError(response, 409, 'PUBLICATION_DAMAGED')).message).toContain(
			'operator repair',
		);
		expect(logs.events()).toMatchObject([
			{
				request_id: response.headers.get('X-Request-Id'),
				error: { name: 'DamagedPublicationError' },
			},
		]);
		expect(await (await bucket.get(nb.publicPublication))?.text()).toBe('{}');
	});

	it('publishes the reviewed preselection and serves it in later previews', async () => {
		const { client, base } = await setup();
		expect(await expectOk(await client.request('GET', `${base}/publication`))).toBeNull();
		const preview = await expectOk(
			await client.request('GET', `${base}/publish-preview`),
			'deep-links.publishPreview',
		);
		expect(preview.files.map(({ path, preselected }) => [path, preselected])).toEqual([
			['data.csv', false],
			['helpers.py', true],
			['lib/util.py', true],
		]);
		const files = preview.files
			.filter((file) => file.preselected)
			.map(({ path, sha256 }) => ({ path, sha256 }));
		const publication = await expectOk(
			await client.request('POST', `${base}/publication`, {
				version_id: preview.version_id,
				approved_integrations: [],
				expected_publication_id: preview.publication?.publication_id ?? null,
				files,
			}),
			'deep-links.publish',
		);
		expect(publication.files.map((file) => file.path).sort()).toEqual([
			'helpers.py',
			'lib/util.py',
			'notebook.py',
			'pyproject.toml',
		]);
		expect(
			await expectOk(
				await client.request('GET', `${base}/publish-preview`),
				'deep-links.publishPreview',
			),
		).toMatchObject({ publication: { publication_id: publication.publication_id } });
		const active = await expectOk(
			await client.request('GET', `${base}/publication`),
			'deep-links.publication',
		);
		assert(active);
		expect(active.publication_id).toBe(publication.publication_id);
		// The version ID and its saved_at come from separate clock reads.
		expect(
			Math.abs(Date.parse(active.version_saved_at) - Date.parse(preview.saved_at)),
		).toBeLessThan(1000);
	});

	it('refuses to make a link public before the notebook is published', async () => {
		const { client, base } = await setup();
		const link = await expectOk(
			await client.request('POST', base, { slug: 'dash' }),
			'deep-links.register',
		);
		const refused = await client.request('PATCH', `${base}/dash`, {
			registration_id: link.registration_id,
			expected_grant_id: null,
			access: { mode: 'public' },
		});
		expect(refused.status).toBe(409);
		expect(await refused.json()).toMatchObject({
			error: { message: expect.stringContaining('Publish the notebook') },
		});
	});

	it.each([
		['a hidden file', { path: '.env' }, 422],
		['a cache file', { path: '__pycache__/helpers.pyc' }, 422],
		['a traversal path', { path: '../helpers.py' }, 422],
		['a drifted hash', { path: 'helpers.py', sha256: '0'.repeat(64) }, 409],
	] as const)('refuses %s', async (_, file, status) => {
		const { client, base, services, project, notebook } = await setup();
		const { version_id } = await expectOk(
			await client.request('GET', `${base}/publish-preview`),
			'deep-links.publishPreview',
		);
		await expectError(
			await client.request('POST', `${base}/publication`, {
				version_id,
				approved_integrations: [],
				expected_publication_id: null,
				files: [{ sha256: 'a'.repeat(64), ...file }],
			}),
			status,
		);
		expect(await services.publicPublications.current(project.id, notebook.id)).toBeNull();
	});

	it('refuses over a token, with the gate off, while moving, or with security labels', async () => {
		const { bucket, client, base, services, project, notebook, nb } = await setup();
		const { version_id } = await expectOk(
			await client.request('GET', `${base}/publish-preview`),
			'deep-links.publishPreview',
		);
		const publish = (api = client) =>
			api.request('POST', `${base}/publication`, {
				version_id,
				files: [],
				approved_integrations: [],
				expected_publication_id: null,
			});

		const gateOff = createTestApi({ bucket });
		await expectError(await publish(gateOff), 422);
		const token = createTestApi({
			bucket,
			deps: {
				publicApps: makePublicConfig(),
				authenticator: {
					authenticate: async () => ({
						id: ACTOR,
						email: 'actor@test.local',
						credential: { kind: 'personal-access-token' },
					}),
				},
			},
		});
		await expectError(await publish(token), 403);

		const meta = NotebookMetaSchema.parse(await (await bucket.get(nb.meta))?.json());
		await bucket.put(nb.meta, JSON.stringify({ ...meta, move_id: 'move-1' }));
		const moving = await publish();
		expect(moving.status).toBe(409);
		expect(await moving.json()).toMatchObject({ error: { code: 'MOVE_IN_PROGRESS' } });
		await bucket.put(nb.meta, JSON.stringify(meta));

		const labeled = createTestApi({
			bucket,
			deps: {
				publicApps: makePublicConfig(),
				resourceSecurity: localResourceSecurity(
					['public', 'internal', 'restricted'],
					makeSubjectContext({ classification: 'restricted', compartments: ['finance'] }),
				),
				policy: { superAdmins: [`${ACTOR}@example.com`] },
			},
		});
		await expectOk(
			await labeled.request(
				'PUT',
				`/projects/${project.id}/notebooks/${notebook.id}/security-labels`,
				{ classification: 'restricted', compartments: ['finance'] },
			),
		);
		await expectError(await publish(labeled), 409);
		expect(await services.publicPublications.current(project.id, notebook.id)).toBeNull();
	});
});

describe('Public launches', () => {
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();

	/** Records what each sandbox received, keyed by sandbox ID. */
	function recordingCompute() {
		const sandboxes = new Map<string, ReturnType<typeof makeFakeSandbox>>();
		const attach = (id: string) => {
			const sandbox = sandboxes.get(id) ?? makeFakeSandbox();
			sandboxes.set(id, sandbox);
			return sandbox.instance;
		};
		const files = (sandboxId: string) =>
			new Map(
				(sandboxes.get(sandboxId)?.calls.writeFile ?? []).flatMap((file) =>
					file.path.startsWith('/workspace/')
						? [
								[
									file.path.slice('/workspace/'.length),
									typeof file.content === 'string' ? file.content : decoder.decode(file.content),
								] as const,
							]
						: [],
				),
			);
		return { compute: { ...makeFakeCompute(), create: attach, connectExisting: attach }, files };
	}

	const WORKSPACE = {
		'data/approved.csv': 'approved\n',
		'data/other.csv': 'other\n',
		'.env': 'SECRET=1\n',
	};

	/** Pull-synced from Git: workspace and `.git` come from each synced commit. */
	const gitSync = (commit: string, code: string) => ({
		repo: 'owner/repo',
		branch: 'main',
		root_path: '',
		commit,
		files: Object.entries({ 'app.py': code, ...WORKSPACE }).map(([path, text]) => ({
			path,
			bytes: encoder.encode(text),
		})),
		git_files: [{ path: 'HEAD', bytes: encoder.encode('ref: refs/heads/main\n') }],
	});

	async function setup({ git = false }: { git?: boolean } = {}) {
		const bucket = await createInitializedBucket();
		const services = createServices(bucket);
		const project = await services.projects.createProject({ name: 'Pub', description: '' }, ACTOR);
		const notebook = git
			? (
					await services.notebooks.synced.create(
						project.id,
						{
							title: 'Dash',
							description: '',
							repo: 'owner/repo',
							branch: 'main',
							root_path: '',
							entry_notebook: 'app.py',
							sync_mode: 'pull',
						},
						ACTOR,
					)
				).meta
			: await services.notebooks.createNotebook(
					project.id,
					{ title: 'Dash', description: '', code: 'print("v1")\n' },
					ACTOR,
				);
		const nb = paths.project(project.id).notebook(notebook.id);
		if (git)
			await services.notebooks.synced.sync(
				project.id,
				notebook.id,
				gitSync('a'.repeat(40), 'print("v1")\n'),
			);
		else
			for (const [path, text] of Object.entries({ ...WORKSPACE, '.git/config': '[core]\n' }))
				await bucket.put(nb.workspaceFile(path), encoder.encode(text));
		const recorded = recordingCompute();
		const client = createTestApi({
			bucket,
			compute: recorded.compute,
			deps: {
				publicApps: makePublicConfig({
					// One visitor per sandbox, so every new visitor cold-starts.
					poolPolicy: { ...makePublicConfig().poolPolicy, maxVisitsPerSession: 1 },
				}),
			},
		});
		const base = `/projects/${project.id}/notebooks/${notebook.id}`;
		const publish = async (approved: string[]) => {
			const preview = await expectOk(
				await client.request('GET', `${base}/deep-links/publish-preview`),
				'deep-links.publishPreview',
			);
			return expectOk(
				await client.request('POST', `${base}/deep-links/publication`, {
					version_id: preview.version_id,
					approved_integrations: [],
					expected_publication_id: preview.publication?.publication_id ?? null,
					files: preview.files
						.filter((file) => approved.includes(file.path))
						.map(({ path, sha256 }) => ({ path, sha256 })),
				}),
				'deep-links.publish',
			);
		};
		await publish(['data/approved.csv']);
		await publishLink(client, project.id, notebook.id, { slug: 'dash' });
		const live = () => services.sessions.listActivePublicApps();
		/** Opens a new visit and returns the files its sandbox received. */
		const visit = async () => {
			const before = new Set((await live()).map((session) => session.sandbox_id));
			const opened = await openVisit(client, 'dash');
			const started = (await live()).find((session) => !before.has(session.sandbox_id));
			return { ...opened, files: started ? recorded.files(started.sandbox_id!) : new Map() };
		};
		const heartbeat = async (token: string) =>
			(
				await client.app.request('/api/public/v1/visits/heartbeat', {
					method: 'POST',
					headers: { [PUBLIC_VISIT_TOKEN_HEADER]: token },
				})
			).status;
		return {
			bucket,
			services,
			project,
			notebook,
			nb,
			client,
			base,
			publish,
			visit,
			heartbeat,
			live,
			...recorded,
		};
	}

	it('launches an original publication without integration approvals', async () => {
		const t = await setup();
		const head = await readHead(t);
		const key = t.nb.publicPublicationRecord(head.publication_id).manifest;
		const { approved_integrations: _approved, ...original } = PublicPublicationManifestSchema.parse(
			JSON.parse(await (await t.bucket.get(key))!.text()),
		);
		await t.bucket.put(key, JSON.stringify(original));
		expect((await t.visit()).files.get('data/approved.csv')).toBe('approved\n');
	});

	it('rejects a same-size staged replacement before launching the public app', async () => {
		const t = await setup();
		const head = await readHead(t);
		await t.bucket.put(
			t.nb.publicPublicationRecord(head.publication_id).file('data/approved.csv'),
			'tampered\n',
		);
		const { events } = captureLogEvents('session_provision');
		const response = await t.client.app.request('/api/public/v1/visits', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ slug: 'dash' }),
		});
		expect(response.status).toBe(503);
		expect(events()).toMatchObject([{ request_id: response.headers.get('X-Request-Id') }]);
		expect(await t.live()).toEqual([]);
	});
	it('restores only the publication: approved files, no unselected, hidden, or Git files', async () => {
		const t = await setup();
		const { status, files } = await t.visit();
		expect(status).toBe('running');
		expect(files.get('notebook.py')).toBe('print("v1")\n');
		expect(files.get('data/approved.csv')).toBe('approved\n');
		expect([...files.keys()].filter((path) => /other|\.env|\.git/.test(path))).toEqual([]);
	});

	it('passes only staged files to the provisioner for a Git-backed public app', async () => {
		const t = await setup({ git: true });
		const head = await readHead(t);
		const provision = vi.spyOn(SandboxProvisioner.prototype, 'provision');
		await t.visit();
		const [options] = provision.mock.calls[0];
		expect(options.workspacePrefix).toBe(
			t.nb.publicPublicationRecord(head.publication_id).filesPrefix,
		);
		expect(options.workspaceArchive).toBeUndefined();
		expect(options.workspaceOverlay).toBeUndefined();
		expect(options.gitPrefix).toBeUndefined();
	});

	it('skips warm pools and filesystem snapshots for public launches', async () => {
		// Git-backed notebooks disable snapshot restore even for member launches.
		const t = await setupProjectAndNotebook();
		await t.services.notebooks.setFsSnapshot(t.project.id, t.notebook.id, {
			snapshot_id: 'snap-editor',
			captured_at: new Date().toISOString(),
		});
		const compute = makeFakeSnapshotCompute();
		const warmPool = new WarmPoolService(
			new WarmPoolStore(t.bucket, 'kubernetes'),
			compute,
			t.services.sessions,
			{
				enabled: true,
				size: 1,
				profiles: [{ key: 'default', resources: {} }],
				creationTimeoutMs: 300_000,
				minimumRemainingMs: 60_000,
			},
		);
		const reserve = vi.spyOn(warmPool, 'reserve');
		const client = createTestApi({
			bucket: t.bucket,
			compute,
			deps: { publicApps: makePublicConfig(), warmPool },
		});
		await publishLink(client, t.project.id, t.notebook.id, { slug: 'dash' });
		const provision = vi.spyOn(SandboxProvisioner.prototype, 'provision');
		expect((await openVisit(client, 'dash')).status).toBe('running');
		expect(reserve).not.toHaveBeenCalled();
		const [options] = provision.mock.calls[0];
		expect(options.restoreFilesystemSnapshotId).toBeUndefined();
		expect(options.existingSandbox).toBeUndefined();
	});

	it('a Git sync does not change a running or newly started visit', async () => {
		const t = await setup({ git: true });
		const first = await t.visit();
		expect(first.files.get('app.py')).toBe('print("v1")\n');
		expect(first.files.get('data/approved.csv')).toBe('approved\n');
		expect([...first.files.keys()].filter((path) => /other|\.env|\.git/.test(path))).toEqual([]);

		await t.services.notebooks.synced.sync(
			t.project.id,
			t.notebook.id,
			gitSync('b'.repeat(40), 'print("v2")\n'),
		);

		expect(await t.heartbeat(first.visit_token)).toBe(200);
		const second = await t.visit();
		expect(second.status).toBe('running');
		expect(second.files.get('app.py')).toBe('print("v1")\n');
	});

	it('a start that resolved a superseded publication never runs it', async () => {
		const t = await setup();
		const publications = (t.client.deps.services ?? t.services).publicPublications;
		const stale = await publications.active(t.project.id, t.notebook.id);
		await t.services.notebooks.updateNotebook(
			t.project.id,
			t.notebook.id,
			{ code: 'print("v2")\n' },
			ACTOR,
		);
		await t.publish([]);
		vi.spyOn(publications, 'active').mockResolvedValueOnce(stale);

		const refused = await t.client.app.request('/api/public/v1/visits', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ slug: 'dash' }),
		});
		expect(refused.status).toBe(503);
		expect(await t.live()).toEqual([]);
		expect((await t.visit()).files.get('notebook.py')).toBe('print("v2")\n');
	});

	it('an editor save does not change a running or newly started visit', async () => {
		const t = await setup();
		const first = await t.visit();
		await t.services.notebooks.updateNotebook(
			t.project.id,
			t.notebook.id,
			{ code: 'print("v2")\n' },
			ACTOR,
		);
		await t.bucket.put(t.nb.workspaceFile('data/approved.csv'), encoder.encode('edited\n'));

		expect(await t.heartbeat(first.visit_token)).toBe(200);
		const second = await t.visit();
		expect(second.status).toBe('running');
		expect(second.files.get('notebook.py')).toBe('print("v1")\n');
		expect(second.files.get('data/approved.csv')).toBe('approved\n');
	});

	it('keeps serving the publication after its version is pruned', async () => {
		const t = await setup();
		await t.services.notebooks.updateNotebook(
			t.project.id,
			t.notebook.id,
			{ code: 'print("v2")\n' },
			ACTOR,
		);
		const { current_version_id } = await t.services.notebooks.getNotebookSource(
			t.project.id,
			t.notebook.id,
		);
		await t.services.sessions.advanceVersionPruneCutoff(
			t.project.id,
			t.notebook.id,
			current_version_id!,
		);
		const { status, files } = await t.visit();
		expect(status).toBe('running');
		expect(files.get('notebook.py')).toBe('print("v1")\n');
	});

	it('publishing the latest version retires the old sandbox and the next visit serves it', async () => {
		const t = await setup();
		const first = await t.visit();
		const [old] = await t.live();
		await t.services.notebooks.updateNotebook(
			t.project.id,
			t.notebook.id,
			{ code: 'print("v2")\n' },
			ACTOR,
		);
		await t.publish([]);

		expect(await t.heartbeat(first.visit_token)).toBe(404);
		expect((await t.live()).map((session) => session.session_id)).not.toContain(old.session_id);
		const next = await t.visit();
		expect(next.files.get('notebook.py')).toBe('print("v2")\n');
		expect(next.files.has('data/approved.csv')).toBe(false);
	});

	it.each(['missing', 'corrupt', 'without its entry', 'listing a hidden file'] as const)(
		'fails closed when the manifest is %s',
		async (kind) => {
			const t = await setup();
			const head = await readHead(t);
			const manifest = t.nb.publicPublicationRecord(head.publication_id).manifest;
			if (kind === 'missing') await t.bucket.delete(manifest);
			else if (kind === 'corrupt') await t.bucket.put(manifest, '{"schema_version":1}');
			else {
				const stored = PublicPublicationManifestSchema.parse(
					JSON.parse(await (await t.bucket.get(manifest))!.text()),
				);
				const files =
					kind === 'without its entry'
						? []
						: [...stored.files, { path: '.env', size_bytes: 1, sha256: '0'.repeat(64) }];
				await t.bucket.put(manifest, JSON.stringify({ ...stored, files }));
			}

			expect((await t.client.app.request('/api/public/v1/apps/dash')).status).toBe(404);
			expect(
				await expectOk(
					await t.client.request('GET', `${t.base}/deep-links/publication`),
					'deep-links.publication',
				),
			).toBeNull();
			await expectError(
				await t.client.app.request('/api/public/v1/visits', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ slug: 'dash' }),
				}),
				404,
			);
			expect(await t.live()).toEqual([]);
		},
	);

	it('leaves member app launches on the current version and workspace', async () => {
		const t = await setup();
		await t.services.notebooks.updateNotebook(
			t.project.id,
			t.notebook.id,
			{ code: 'print("v2")\n' },
			ACTOR,
		);
		const member = await expectOk(
			await t.client.request('POST', `${t.base}/sessions`, { mode: 'app', app_visit_id: 'm' }),
			'sessions.create',
		);
		const session = await t.services.sessions.getSession(
			t.project.id,
			SessionId.parse(member.session_id),
		);
		const files = t.files(session.sandbox_id!);
		expect(files.get('notebook.py')).toBe('print("v2")\n');
		expect(files.get('data/other.csv')).toBe('other\n');
		expect(session.source_version_id).toBe(
			(await t.services.notebooks.getNotebookSource(t.project.id, t.notebook.id))
				.current_version_id,
		);
	});

	async function readHead(t: Awaited<ReturnType<typeof setup>>) {
		const object = await t.bucket.get(t.nb.publicPublication);
		return PublicPublicationHeadSchema.parse(await object?.json());
	}
});
