import { describe, expect, it } from 'vitest';
import { paths, signAppJobCredential, signProxyToken } from '@marimo-hub/core';
import { JobRunResponseSchema } from './schemas';
import { authorizeProxyRequest } from '../sandboxProxy';
import { expectOk } from '../testing';
import { z } from 'zod';
import { createAppJobsFixture } from '../testing/appJobs';

const OPERATIONS = ['refresh', 'trigger', 'get_run', 'list_active_runs', 'list_project_runs'];

async function assertDenied(
	f: Awaited<ReturnType<typeof createAppJobsFixture>>,
	credential: string,
	status: number,
) {
	for (const operation of OPERATIONS)
		expect((await f.call(operation, undefined, credential)).status, operation).toBe(status);
	expect(await f.services.jobRuns.listActive()).toEqual([]);
}

describe('app jobs and public apps', () => {
	it('keeps member triggers and history working', async () => {
		const f = await createAppJobsFixture();
		const run = await expectOk(await f.call('trigger'), JobRunResponseSchema.loose().parse);
		expect(run.triggered_by).toBe(f.user);
		const history = await expectOk(
			await f.call('list_project_runs', {}),
			z.object({ items: z.array(JobRunResponseSchema) }).parse,
		);
		expect(history.items.map((item) => item.run_id)).toEqual([run.run_id]);
		const { credential } = await expectOk(
			await f.call('refresh', {}),
			z.object({ credential: z.string() }).parse,
		);
		expect((await f.call('list_active_runs', undefined, credential)).status).toBe(200);
	});

	it('rejects .pub. routing tokens', async () => {
		const f = await createAppJobsFixture();
		const routingToken = await signProxyToken(f.project.id, f.visit.session_id, f.secret, 'public');
		const credential = await signAppJobCredential({ ...f.claims, routingToken }, f.secret);
		await assertDenied(f, credential, 401);
	});

	// The app visit, assignment and member authorization all stay valid: only the audience changes.
	it('neither issues nor accepts credentials for public-audience sessions', async () => {
		const f = await createAppJobsFixture();
		const key = paths.session(f.project.id, f.visit.session_id);
		const stored = z.looseObject({}).parse(await (await f.bucket.get(key))?.json());
		await f.bucket.put(key, JSON.stringify({ ...stored, audience: 'public' }));

		const decision = await authorizeProxyRequest(
			new Request(`http://hub.test/proxy/${f.claims.routingToken}/`),
			f.client.deps,
		);
		expect(decision.kind).toBe('forward');
		expect(decision).not.toHaveProperty('appJobCredential');
		expect(decision).not.toHaveProperty('appJobsEndpoint');
		await assertDenied(f, f.credential, 403);
	});
});
