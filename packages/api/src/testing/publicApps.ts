import { DEFAULT_APP_POOL_POLICY, Millis, createServices } from '@marimo-hub/core';
import type { NotebookId, ProjectId } from '@marimo-hub/core';
import { ACTOR, makeFakeCompute } from '@marimo-hub/core/testing';
import { createInitializedBucket, createTestApi as createApiFixture, expectOk } from './index';
import type { TestApiOptions } from './index';
import type { PublicAppsConfig } from '../context';

const PUBLIC_SECRET = 'test-public-app-links-signing-secret-32-bytes!';
export function makePublicConfig(overrides: Partial<PublicAppsConfig> = {}): PublicAppsConfig {
	return {
		signingSecret: PUBLIC_SECRET,
		allowProjectIntegrations: false,
		maxConcurrentSessions: 5,
		maxSessionsPerClient: 4,
		maxSessionsPerClientPerNotebook: 2,
		coldStartsPerClientPerMinute: 4,
		maxConcurrentStarts: 32,
		poolPolicy: {
			...DEFAULT_APP_POOL_POLICY,
			initialLeaseMs: 60_000,
			maxSessionsPerVersion: 2,
			maxVisitsPerSession: 5,
			idleMs: Millis.of(300_000),
		},
		idleTimeoutMs: Millis.of(300_000),
		maxLifetimeMs: Millis.of(3_600_000),
		visitTokenTtlSeconds: 600,
		...overrides,
	};
}

export function createPublicTestApi(options: TestApiOptions = {}) {
	const compute = options.compute ?? makeFakeCompute();
	return createApiFixture({
		...options,
		compute: Object.assign(compute, {
			capabilities: { multiPort: false, ...compute.capabilities, publicAppIsolation: true },
		}),
	});
}

export async function setupProjectAndNotebook() {
	const bucket = await createInitializedBucket();
	const services = createServices(bucket);
	const project = await services.projects.createProject(
		{ name: 'Public Demo', description: '' },
		ACTOR,
	);
	const notebook = await services.notebooks.createNotebook(
		project.id,
		{ title: 'Sales Dashboard', description: '', code: 'import marimo' },
		ACTOR,
	);
	const { version_id } = await services.publicPublications.preview(project.id, notebook.id);
	await services.publicPublications.publish(
		project.id,
		notebook.id,
		{ version_id, files: [], approved_integrations: [], expected_publication_id: null },
		ACTOR,
	);
	return { bucket, services, project, notebook };
}

export async function publishLink(
	client: ReturnType<typeof createPublicTestApi>,
	pid: ProjectId,
	nid: NotebookId,
	{ slug }: { slug: string },
) {
	const base = `/projects/${pid}/notebooks/${nid}/deep-links`;
	const link = await expectOk(await client.request('POST', base, { slug }), 'deep-links.register');
	await expectOk(
		await client.request('PATCH', `${base}/${slug}`, {
			registration_id: link.registration_id,
			expected_grant_id: null,
			access: { mode: 'public' },
		}),
	);
	return link;
}
