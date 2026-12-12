import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryBucket } from '@marimo-hub/core/testing/memory-bucket';
import { createServices } from '../index';
import { ACTOR } from '../../testing';
import {
	ConflictError,
	MoveInProgressError,
	PreconditionFailedError,
	ValidationError,
} from '../../errors';
import type { NotebookId, ProjectId } from '../../ids';
import { paths } from '../../paths';
import { sha256Hex } from '../../internal/sha256';
import { PUBLIC_PUBLICATION_LIMITS, PublicPublicationHeadSchema } from '../../publicPublication';
import { NotebookMetaSchema, SourceSchema, readStored } from '../../schema';
import {
	PUBLIC_PUBLICATION_RETENTION_MS,
	PublicPublicationService,
} from './PublicPublicationService';

const enc = (value: string) => new TextEncoder().encode(value);

let bucket: MemoryBucket;
let services: ReturnType<typeof createServices>;
let pid: ProjectId;
let nid: NotebookId;

const nb = () => paths.project(pid).notebook(nid);
const writeWorkspace = (path: string, text: string) =>
	bucket.put(nb().workspaceFile(path), enc(text));
const stagedPaths = async (publicationId: string) => {
	const prefix = nb().publicPublicationRecord(publicationId).filesPrefix;
	const listed = await bucket.list({ prefix });
	return listed.objects.map((object) => object.key.slice(prefix.length)).sort();
};

beforeEach(async () => {
	bucket = new MemoryBucket();
	services = createServices(bucket);
	await services.catalog.initialize(ACTOR);
	const project = await services.projects.createProject({ name: 'Apps', description: '' }, ACTOR);
	const notebook = await services.notebooks.createNotebook(
		project.id,
		{ title: 'Sales', description: '', code: 'import marimo\nimport helpers\n' },
		ACTOR,
	);
	pid = project.id;
	nid = notebook.id;
	await writeWorkspace('helpers.py', 'from lib import util\n');
	await writeWorkspace('lib/util.py', 'X = 1\n');
	await writeWorkspace('data/sales.csv', 'region,total\n');
	await writeWorkspace('.env', 'SECRET=1\n');
	await writeWorkspace('.git/config', '[core]\n');
	await writeWorkspace('__pycache__/helpers.cpython-312.pyc', 'bytecode');
	await writeWorkspace('__marimo__/session/notebook.py.json', '{}');
});
afterEach(() => vi.restoreAllMocks());

const preview = () => services.publicPublications.preview(pid, nid);
/** The data file, approved so a publish differs from one that leaves it out. */
const salesFile = async () =>
	(await preview()).files.find((file) => file.path === 'data/sales.csv')!;
const publish = async (files: { path: string; sha256: string }[] = [], versionId?: string) =>
	services.publicPublications.publish(
		pid,
		nid,
		{
			expected_publication_id: (await preview()).publication?.publication_id ?? null,
			approved_integrations: [],
			version_id: versionId ?? (await preview()).version_id,
			files,
		},
		ACTOR,
	);

describe('PublicPublicationService', () => {
	it.each([false, true])(
		'reviews and stages the moved workspace with stale legacy files = %s',
		async (stale) => {
			const destination = await services.projects.createProject(
				{ name: 'Destination', description: '' },
				ACTOR,
			);
			const meta = await services.notebooks.getNotebookMeta(pid, nid);
			const moved = await services.moves.move({
				source: pid,
				destination: destination.id,
				notebookId: nid,
				actor: ACTOR,
				expectedVersion: meta.updated_at,
				authorize: async () => {},
			});
			pid = destination.id;
			expect(moved.workspace_generation).toBeTruthy();
			if (stale) {
				await writeWorkspace('helpers.py', 'stale');
				await writeWorkspace('old.csv', 'obsolete');
			}
			const workspace = nb().workspaceAt(moved.workspace_generation);
			await bucket.put(workspace.workspaceFile('notebook.py'), enc('uncommitted'));
			await bucket.put(workspace.workspaceFile('pyproject.toml'), enc('uncommitted'));
			const review = await preview();
			expect(review.files.map((file) => file.path)).not.toContain('old.csv');
			const helpers = review.files.find((file) => file.path === 'helpers.py');
			expect(helpers?.sha256).toBe(await sha256Hex('from lib import util\n'));
			const { publication } = await publish(review.files);
			const prefix = nb().publicPublicationRecord(publication.publication_id).filesPrefix;
			expect(await (await bucket.get(`${prefix}helpers.py`))?.text()).toBe(
				'from lib import util\n',
			);
			const version = nb().version(publication.version_id);
			for (const [file, key] of [
				['notebook.py', version.code],
				['pyproject.toml', version.deps],
			] as const) {
				expect(await (await bucket.get(prefix + file))?.text()).toBe(
					await (await bucket.get(key))?.text(),
				);
			}
		},
	);

	it('lists publishable files and preselects modules the entry notebook imports', async () => {
		const result = await preview();
		const source = await services.notebooks.getNotebook(pid, nid);
		expect(result.version_id).toBe(source.source.current_version_id);
		expect(result.commit).toBeNull();
		expect(result.entry_notebook).toMatchObject({
			path: 'notebook.py',
			sha256: await sha256Hex('import marimo\nimport helpers\n'),
		});
		expect(result.pyproject?.path).toBe('pyproject.toml');
		expect(result.files.map(({ path, preselected }) => [path, preselected])).toEqual([
			['data/sales.csv', false],
			['helpers.py', true],
			['lib/util.py', true],
		]);
		expect(result.publication).toBeNull();
	});

	it('stages only the entry notebook and pyproject.toml when no files are approved', async () => {
		const { publication, changed } = await publish();
		expect(changed).toBe(true);
		expect(await stagedPaths(publication.publication_id)).toEqual([
			'notebook.py',
			'pyproject.toml',
		]);
		expect(await services.publicPublications.current(pid, nid)).toEqual(publication);
	});

	it.each(['head', 'manifest', 'missing', 'duplicate'])(
		'rejects a damaged %s on review and publish',
		async (kind) => {
			const { publication } = await publish();
			const key =
				kind === 'head'
					? nb().publicPublication
					: nb().publicPublicationRecord(publication.publication_id).manifest;
			if (kind === 'missing') await bucket.delete(key);
			else
				await bucket.put(
					key,
					kind === 'duplicate'
						? JSON.stringify({
								...publication,
								files: [...publication.files, publication.files[0]],
							})
						: '{}',
				);
			expect(await services.publicPublications.active(pid, nid)).toBeNull();
			expect((await preview()).publication).toBeNull();
			const attempt = publish();
			await expect(attempt).rejects.toBeInstanceOf(ConflictError);
			await expect(attempt).rejects.toMatchObject({
				name: 'DamagedPublicationError',
				message: expect.stringContaining('operator repair'),
			});
		},
	);
	it('repeating the active publication changes nothing', async () => {
		const first = await publish();
		const again = await publish();
		expect(again).toEqual({ publication: first.publication, changed: false });
		expect(
			(await bucket.list({ prefix: nb().publicPublicationsPrefix, delimiter: '/' }))
				.delimitedPrefixes,
		).toHaveLength(1);
	});

	it('repeating a publication after an approved file changed is a 409', async () => {
		const helpers = (await preview()).files.find((file) => file.path === 'helpers.py')!;
		await publish([helpers]);
		await writeWorkspace('helpers.py', 'from lib import util\nY = 2\n');
		await expect(publish([helpers])).rejects.toBeInstanceOf(ConflictError);
	});

	it('rejects a stale review on the next CAS attempt and accepts an equivalent retry', async () => {
		const { version_id } = await preview();
		const input = {
			version_id,
			files: [],
			expected_publication_id: null,
			approved_integrations: [],
		};
		const put = bucket.put.bind(bucket);
		const sales = await salesFile();
		vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
			if (key === nb().publicPublication) {
				vi.mocked(bucket.put).mockRestore();
				await publish([sales]);
			}
			return put(key, value, options);
		});
		await expect(
			services.publicPublications.publish(pid, nid, input, ACTOR),
		).rejects.toBeInstanceOf(ConflictError);
		expect(
			(await services.publicPublications.publish(pid, nid, { ...input, files: [sales] }, ACTOR))
				.changed,
		).toBe(false);
	});

	it('keeps its publication when the head write lands but reports a conflict', async () => {
		const put = bucket.put.bind(bucket);
		let ambiguous = true;
		vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
			const result = await put(key, value, options);
			if (key === nb().publicPublication && ambiguous) {
				ambiguous = false;
				throw new PreconditionFailedError();
			}
			return result;
		});
		const { publication, changed } = await publish();
		vi.restoreAllMocks();
		expect(changed).toBe(true);
		expect(await services.publicPublications.current(pid, nid)).toEqual(publication);
		expect(await stagedPaths(publication.publication_id)).toEqual([
			'notebook.py',
			'pyproject.toml',
		]);
	});

	it('does not overwrite a later publication after its own write landed', async () => {
		const sales = await salesFile();
		const put = bucket.put.bind(bucket);
		let interleaved = false;
		let later: Awaited<ReturnType<typeof publish>> | undefined;
		vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
			const result = await put(key, value, options);
			if (key === nb().publicPublication && !interleaved) {
				interleaved = true;
				later = await publish([sales]);
				throw new PreconditionFailedError();
			}
			return result;
		});
		const { publication } = await publish();
		vi.restoreAllMocks();
		expect(await services.publicPublications.current(pid, nid)).toEqual(later!.publication);
		const head = await readStored(
			PublicPublicationHeadSchema,
			(await bucket.get(nb().publicPublication))!,
			nb().publicPublication,
		);
		expect(head.previous_publication_id).toBe(publication.publication_id);
		expect(await stagedPaths(publication.publication_id)).toEqual([
			'notebook.py',
			'pyproject.toml',
		]);
	});

	it('refuses a hidden entry notebook', async () => {
		const source = await readStored(SourceSchema, (await bucket.get(nb().source))!, nb().source);
		await bucket.put(
			nb().source,
			JSON.stringify({ ...source, entry_notebook: '.internal/app.py' }),
		);
		await expect(preview()).rejects.toBeInstanceOf(ConflictError);
	});

	it.each([1, PUBLIC_PUBLICATION_LIMITS.maxFileBytes])(
		'bounds in-flight source bytes through readback at %i bytes per file',
		async (size) => {
			for (let i = 0; i < 36; i++) await writeWorkspace(`data/${i}`, 'x');
			const { files, version_id } = await preview();
			const selected = files
				.filter((file) => /^data\/\d+$/.test(file.path))
				.slice(0, size === 1 ? 36 : 3);
			const keys = new Set(selected.map((file) => nb().workspaceFile(file.path)));
			// Simulate large reservations without allocating hundreds of megabytes in the fixture.
			const list = bucket.list.bind(bucket);
			vi.spyOn(bucket, 'list').mockImplementation(async (options) => {
				const page = await list(options);
				return {
					...page,
					objects: page.objects.map((object) =>
						keys.has(object.key) ? { ...object, size } : object,
					),
				};
			});
			const get = bucket.get.bind(bucket);
			let pending = 0,
				peak = 0;
			vi.spyOn(bucket, 'get').mockImplementation(async (key) => {
				if (keys.has(key)) {
					pending += size;
					peak = Math.max(peak, pending);
				}
				const result = await get(key);
				if (key.includes('/files/') && keys.has(nb().workspaceFile(key.split('/files/')[1])))
					pending -= size;
				return result;
			});
			await services.publicPublications.publish(
				pid,
				nid,
				{ files: selected, version_id, expected_publication_id: null, approved_integrations: [] },
				ACTOR,
			);
			expect(peak).toBe(size === 1 ? 16 : 2 * size);
			expect(pending).toBe(0);
		},
	);
	it('publishes as many files as a workspace holds, not just 50', async () => {
		for (let index = 0; index < 120; index++)
			await writeWorkspace(`data/thumbs/${index}.jpg`, `image ${index}`);
		const { files } = await preview();
		const { publication } = await publish(files);
		expect(publication.files).toHaveLength(files.length + 2);
		expect(await stagedPaths(publication.publication_id)).toHaveLength(files.length + 2);
	});

	it('stages an approved file whose hash matches the review', async () => {
		const reviewed = await preview();
		const helpers = reviewed.files.find((file) => file.path === 'helpers.py')!;
		const { publication } = await publish([helpers]);
		expect(await stagedPaths(publication.publication_id)).toEqual([
			'helpers.py',
			'notebook.py',
			'pyproject.toml',
		]);
		const staged = await bucket.get(
			nb().publicPublicationRecord(publication.publication_id).file('helpers.py'),
		);
		expect(await staged!.text()).toBe('from lib import util\n');
		expect(publication.files).toContainEqual({
			path: 'helpers.py',
			size_bytes: helpers.size_bytes,
			sha256: helpers.sha256,
		});
	});

	it.each([
		'.env',
		'.git/config',
		'__pycache__/helpers.cpython-312.pyc',
		'__marimo__/session/notebook.py.json',
		'../helpers.py',
		'notebook.py',
	])('rejects %j and stages nothing', async (path) => {
		await expect(publish([{ path, sha256: '0'.repeat(64) }])).rejects.toBeInstanceOf(
			ValidationError,
		);
		expect((await bucket.list({ prefix: nb().publicPublicationsPrefix })).objects).toEqual([]);
	});

	it('refuses with 409 when the version or a reviewed file drifted', async () => {
		const reviewed = await preview();
		const helpers = reviewed.files.find((file) => file.path === 'helpers.py')!;
		await services.notebooks.commitSession(pid, nid, { code: 'import marimo\n' }, ACTOR);
		await expect(publish([], reviewed.version_id)).rejects.toBeInstanceOf(ConflictError);
		await writeWorkspace('helpers.py', 'changed = True\n');
		await expect(publish([helpers])).rejects.toBeInstanceOf(ConflictError);
		await expect(publish([{ path: 'missing.py', sha256: helpers.sha256 }])).rejects.toBeInstanceOf(
			ConflictError,
		);
		expect(await services.publicPublications.current(pid, nid)).toBeNull();
	});

	it('refuses while the notebook is moving or labeled', async () => {
		const meta = NotebookMetaSchema.parse(await (await bucket.get(nb().meta))?.json());
		await bucket.put(nb().meta, JSON.stringify({ ...meta, move_id: 'move-1' }));
		await expect(publish([], 'ignored')).rejects.toBeInstanceOf(MoveInProgressError);
		await bucket.put(
			nb().meta,
			JSON.stringify({
				...meta,
				security_labels: { classification: 'secret', compartments: [] },
			}),
		);
		await expect(publish([], 'ignored')).rejects.toBeInstanceOf(ConflictError);
	});

	it('keeps the active publication when staging fails', async () => {
		const { publication } = await publish();
		const put = bucket.put.bind(bucket);
		vi.spyOn(bucket, 'put').mockImplementation((key, value, options) =>
			key.endsWith('/files/pyproject.toml')
				? Promise.reject(new Error('disk full'))
				: put(key, value, options),
		);
		await expect(publish([await salesFile()])).rejects.toThrow('disk full');
		vi.restoreAllMocks();
		expect(await services.publicPublications.current(pid, nid)).toEqual(publication);
		expect(
			(await bucket.list({ prefix: nb().publicPublicationsPrefix, delimiter: '/' }))
				.delimitedPrefixes,
		).toEqual([nb().publicPublicationRecord(publication.publication_id).base]);
	});

	it('waits for slower copies before cleaning up a failed publish', async () => {
		const sales = await salesFile();
		const put = bucket.put.bind(bucket);
		vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
			if (key.endsWith('/files/pyproject.toml')) throw new Error('disk full');
			if (key.endsWith('/files/data/sales.csv'))
				await new Promise((resolve) => setTimeout(resolve, 50));
			return put(key, value, options);
		});
		await expect(publish([sales])).rejects.toThrow('disk full');
		// Let any copy still in flight land before looking.
		await new Promise((resolve) => setTimeout(resolve, 100));
		vi.restoreAllMocks();
		expect((await bucket.list({ prefix: nb().publicPublicationsPrefix })).objects).toEqual([]);
	});

	it('changes the public access state on every publish of a public notebook', async () => {
		const target = { kind: 'app' as const, project_id: pid, notebook_id: nid };
		const link = await services.deepLinks.register('sales', target, ACTOR);
		expect(await services.deepLinks.publicAccessState(pid, nid)).toBeNull();
		await publish();
		expect(await services.deepLinks.publicAccessState(pid, nid)).toBeNull();
		await services.deepLinks.setAccess(
			'sales',
			target,
			link.registration_id,
			{ mode: 'public', expected_grant_id: null },
			ACTOR,
		);
		const first = await services.deepLinks.publicAccessState(pid, nid);
		await publish([await salesFile()]);
		const second = await services.deepLinks.publicAccessState(pid, nid);
		expect(first).not.toBeNull();
		expect(second).not.toBeNull();
		expect(second).not.toBe(first);
	});

	it('prunes aged superseded publications but keeps the active and previous ones', async () => {
		let now = Date.now();
		const service = new PublicPublicationService(bucket, () => now);
		const ids: string[] = [];
		for (let index = 0; index < 4; index++) {
			const { version_id, files } = await service.preview(pid, nid);
			const approved = index % 2 ? files.filter((file) => file.path === 'data/sales.csv') : [];
			ids.push(
				(
					await service.publish(
						pid,
						nid,
						{
							expected_publication_id: ids.at(-1) ?? null,
							approved_integrations: [],
							version_id,
							files: approved,
						},
						ACTOR,
					)
				).publication.publication_id,
			);
			now += 1000;
		}
		expect(await service.pruneSuperseded(pid, nid)).toBe(0);
		now += PUBLIC_PUBLICATION_RETENTION_MS;
		expect(await service.pruneSuperseded(pid, nid)).toBe(2);
		const remaining = (await bucket.list({ prefix: nb().publicPublicationsPrefix, delimiter: '/' }))
			.delimitedPrefixes;
		expect(remaining).toEqual(ids.slice(2).map((id) => nb().publicPublicationRecord(id).base));
	});
});

describe('PublicPublicationService with a synced notebook', () => {
	it('reviews the synced version with its commit', async () => {
		const { meta } = await services.notebooks.synced.create(
			pid,
			{
				title: 'Synced',
				description: '',
				repo: 'owner/repo',
				branch: 'main',
				entry_notebook: 'apps/app.py',
				root_path: '',
			},
			ACTOR,
		);
		await services.notebooks.synced.sync(pid, meta.id, {
			repo: 'owner/repo',
			branch: 'main',
			root_path: '',
			commit: 'commit-aaaa',
			files: [
				{ path: 'apps/app.py', bytes: enc('from .charts import bar\n') },
				{ path: 'apps/charts.py', bytes: enc('') },
				{ path: '.env', bytes: enc('SECRET=1') },
			],
		});
		const result = await services.publicPublications.preview(pid, meta.id);
		expect(result.commit).toBe('commit-aaaa');
		expect(result.entry_notebook.path).toBe('apps/app.py');
		expect(result.pyproject).toBeNull();
		expect(result.files).toEqual([
			expect.objectContaining({ path: 'apps/charts.py', preselected: true }),
		]);
	});
});
