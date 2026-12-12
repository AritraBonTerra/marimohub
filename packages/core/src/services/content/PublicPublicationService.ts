import { SessionService } from '../runtime/SessionService';
import { isTerminal } from '../runtime/sessionState';
import { decodeTime, isValid, ulid } from 'ulidx';
import type { Bucket } from '../../ports/bucket';
import {
	DomainError,
	UnavailableError,
	ConflictError,
	NotFoundError,
	ValidationError,
} from '../../errors';
import { isPublicDeepLink } from '../../deepLinks';
import type { DeepLinkService } from './DeepLinkService';
import type { IntegrationEntry } from '../../ports/integrations';
import type { ProjectIntegrationsService } from '../integrations/contracts';
import { NotebookId, ProjectId } from '../../ids';
import type { UserId, VersionId } from '../../ids';
import { workspaceSourcePolicy } from '../../integrations/remoteWorkspace';
import { paths } from '../../paths';
import {
	PUBLIC_PUBLICATION_LIMITS,
	approvalsCurrent,
	PublicPublicationHeadSchema,
	PublicPublicationManifestSchema,
	localImportClosure,
	publicPublicationPathProblem,
} from '../../publicPublication';
import type {
	ApprovedIntegration,
	PublicPublicationFile,
	PublicPublicationHead,
	PublicPublicationManifest,
} from '../../publicPublication';
import {
	NotebookMetaSchema,
	SourceSchema,
	StoredObjectError,
	VersionSchema,
	readStored,
} from '../../schema';
import { mapWithConcurrency, settleAllOrThrow } from '../../concurrency';
import { sha256Hex } from '../../internal/sha256';
import { decodeUtf8PreservingBom } from '../../text';
import { withCasRetry } from '../catalog/cas';
import { deleteByPrefix, listAllObjects, listAllPrefixes } from '../catalog/storage';
import { assertNotMoving } from './notebookMoveRecord';

/** Minimum age from publication ID creation, not from the time the head was replaced. */
export const PUBLIC_PUBLICATION_RETENTION_MS = 60 * 60_000;

const HASH_CONCURRENCY = 4;
const COPY_CONCURRENCY = 16;
/** Total module text the preview holds for its import scan; modules past it are not followed. */
const MAX_IMPORT_SCAN_BYTES = 8 * 1024 * 1024;

export interface PublicPublicationPreview {
	version_id: VersionId;
	commit: string | null;
	saved_at: string;
	entry_notebook: PublicPublicationFile;
	pyproject: PublicPublicationFile | null;
	files: (PublicPublicationFile & { preselected: boolean })[];
	publication: PublicPublicationManifest | null;
}

export interface PublishPublicationInput {
	expected_publication_id: string | null;
	approved_integrations: ApprovedIntegration[];
	version_id: string;
	files: { path: string; sha256: string }[];
}

interface CommittedFile {
	path: string;
	key: string;
	size?: number;
}

async function copyReviewedFiles(
	sources: CommittedFile[],
	copy: (file: CommittedFile) => Promise<PublicPublicationFile>,
) {
	const { maxFileBytes } = PUBLIC_PUBLICATION_LIMITS;
	const files: PublicPublicationFile[] = [];
	let batch: CommittedFile[] = [];
	let reserved = 0;
	for (const source of sources) {
		// The committed entry has no listed size. Reserve a full slot before fetching it.
		const size = source.size ?? maxFileBytes;
		if (batch.length === COPY_CONCURRENCY || reserved + size > 2 * maxFileBytes) {
			files.push(...(await settleAllOrThrow(batch.map(copy))));
			batch = [];
			reserved = 0;
		}
		batch.push(source);
		reserved += size;
	}
	files.push(...(await settleAllOrThrow(batch.map(copy))));
	return files;
}

export async function readPublicPublicationHead(
	bucket: Bucket,
	projectId: ProjectId,
	notebookId: NotebookId,
): Promise<PublicPublicationHead | null> {
	const key = paths.project(projectId).notebook(notebookId).publicPublication;
	const object = await bucket.get(key);
	return object ? readStored(PublicPublicationHeadSchema, object, key) : null;
}

export interface PublicationIntegrations {
	enabled: boolean;
	integrations?: ProjectIntegrationsService;
}

export function isPublicAppIntegration(entry: IntegrationEntry) {
	return (
		entry.scope === 'project' &&
		entry.enabled &&
		entry.kind !== 'mcp_server' &&
		entry.kind !== 'otlp_traces'
	);
}

export async function reviewProjectIntegrations(
	{ enabled, integrations }: PublicationIntegrations,
	pid: ProjectId,
): Promise<ApprovedIntegration[]> {
	if (!enabled || !integrations) return [];
	return snapshotIntegrations(integrations, pid);
}

async function snapshotIntegrations(
	integrations: ProjectIntegrationsService | undefined,
	pid: ProjectId,
) {
	if (!integrations) throw new UnavailableError('Cannot verify public app integrations.');
	return (await integrations.list(pid, { projectOnly: true }))
		.filter(isPublicAppIntegration)
		.map(({ id, name, kind, updated_at }) => ({ id, name, kind, revision: updated_at }));
}

class PublicationChangedError extends ConflictError {
	readonly name = 'PublicationChangedError';
}

function missingIfCorrupt(error: unknown) {
	if (error instanceof StoredObjectError) return null;
	throw error;
}

export class DamagedPublicationError extends DomainError {
	readonly code = 'PUBLICATION_DAMAGED';
	readonly status = 409;
	readonly name = 'DamagedPublicationError';
	constructor(cause?: StoredObjectError) {
		super('The stored public publication is damaged and requires operator repair.', { cause });
	}
}

function conflictIfCorrupt(error: unknown): never {
	if (error instanceof StoredObjectError) throw new DamagedPublicationError(error);
	throw error;
}

const drifted = (what: string) =>
	new ConflictError(`${what} changed since it was reviewed. Review the publication again.`);

/**
 * Owns each notebook's `public-publication.json` head and the immutable approved publications
 * it points at: a manifest plus staged copies of the reviewed files.
 */
export class PublicPublicationService {
	constructor(
		private readonly bucket: Bucket,
		private readonly now: () => number = Date.now,
		private readonly sessions = new SessionService(bucket),
	) {}

	async current(
		projectId: ProjectId,
		notebookId: NotebookId,
	): Promise<PublicPublicationManifest | null> {
		return this.active(projectId, notebookId, 'review');
	}

	/**
	 * The publication public launches serve, or null when its head or manifest is missing,
	 * corrupt, or not this notebook's. Storage failures still throw.
	 */
	async active(
		projectId: ProjectId,
		notebookId: NotebookId,
		view: 'launch' | 'review' = 'launch',
	): Promise<PublicPublicationManifest | null> {
		const head = await readPublicPublicationHead(this.bucket, projectId, notebookId).catch(
			missingIfCorrupt,
		);
		if (!head) return null;
		const manifest = await this.manifest(projectId, notebookId, head.publication_id);
		return manifest && view === 'review' && head.legacy_approval
			? { ...manifest, approved_integrations: head.legacy_approval.approved_integrations }
			: manifest;
	}

	private async manifest(projectId: ProjectId, notebookId: NotebookId, publicationId: string) {
		const key = paths
			.project(projectId)
			.notebook(notebookId)
			.publicPublicationRecord(publicationId).manifest;
		const object = await this.bucket.get(key);
		if (!object) return null;
		const manifest = await readStored(PublicPublicationManifestSchema, object, key).catch(
			missingIfCorrupt,
		);
		if (manifest?.publication_id !== publicationId || manifest.notebook_id !== notebookId)
			return null;
		// Only this service writes manifests, but a launch must not trust one it could not have written.
		const listed = manifest.files.map((file) => file.path);
		const wellFormed =
			new Set(listed).size === listed.length &&
			listed.includes(manifest.entry_notebook) &&
			listed.every((path) => publicPublicationPathProblem(path) === null);
		return wellFormed ? manifest : null;
	}

	async bindProject(projectId: ProjectId, links: DeepLinkService, policy: PublicationIntegrations) {
		const prefix = `projects/${projectId}/notebooks/`;
		await mapWithConcurrency(await listAllPrefixes(this.bucket, prefix), 16, async (key) => {
			const id = key.slice(prefix.length).replace(/\/$/, '');
			if (!NotebookId.is(id)) return;
			try {
				await this.bindIntegrations(projectId, id, links, policy);
			} catch (error) {
				// A concurrent publication already carries an explicit list.
				if (!(error instanceof PublicationChangedError)) throw error;
			}
		});
	}

	async migrateIntegrationApproval(
		key: string,
		links: DeepLinkService,
		policy: PublicationIntegrations,
	) {
		const match = /^projects\/([^/]+)\/notebooks\/([^/]+)\/public-publication\.json$/.exec(key);
		if (match && ProjectId.is(match[1]) && NotebookId.is(match[2]))
			await this.bindIntegrations(match[1], match[2], links, policy);
	}

	/** Conversion preserves the publication ID and existing visit tokens. */
	async bindIntegrations(
		projectId: ProjectId,
		notebookId: NotebookId,
		deepLinks: DeepLinkService,
		policy: PublicationIntegrations,
	) {
		const manifest = await this.active(projectId, notebookId);
		if (!manifest) return null;
		if (manifest.approved_integrations)
			return {
				manifest,
				approved: manifest.approved_integrations,
				blocked: !policy.enabled && manifest.approved_integrations.length > 0,
				legacy: undefined,
			};
		const key = paths.project(projectId).notebook(notebookId).publicPublication;
		return withCasRetry(this.bucket, async (cas) => {
			const object = await this.bucket.get(key);
			if (!object) return null;
			const head = await readStored(PublicPublicationHeadSchema, object, key);
			if (head.publication_id !== manifest.publication_id)
				throw new PublicationChangedError('The publication changed during conversion.');
			if (!head.legacy_approval) {
				const links = (
					await deepLinks.list(
						{ kind: 'app', project_id: projectId, notebook_id: notebookId },
						'reconcile',
					)
				).filter(isPublicDeepLink);
				const included = links.filter((link) => link.access.allow_project_integrations);
				head.legacy_approval = {
					approved_integrations:
						included.length > 0 ? await snapshotIntegrations(policy.integrations, projectId) : [],
					included_grants: included.map((link) => link.access.grant_id),
					excluded_grants: links
						.filter((link) => !link.access.allow_project_integrations)
						.map((link) => link.access.grant_id),
				};
				await cas.put(key, JSON.stringify(head), { onlyIfEtagMatches: object.etag });
			}
			const approved = head.legacy_approval.approved_integrations;
			return {
				manifest,
				approved,
				legacy: head.legacy_approval,
				blocked: !policy.enabled && approved.length > 0,
			};
		});
	}

	async transferLegacyGrant(
		projectId: ProjectId,
		notebookId: NotebookId,
		from: string,
		to: string,
	) {
		const key = paths.project(projectId).notebook(notebookId).publicPublication;
		await withCasRetry(this.bucket, async (cas) => {
			const object = await this.bucket.get(key);
			if (!object) return;
			const head = await readStored(PublicPublicationHeadSchema, object, key);
			const grants = [
				head.legacy_approval?.excluded_grants,
				head.legacy_approval?.included_grants,
			].find((ids) => ids?.includes(from));
			if (!grants) return;
			grants.splice(grants.indexOf(from), 1, to);
			await cas.put(key, JSON.stringify(head), { onlyIfEtagMatches: object.etag });
		});
	}

	async preview(projectId: ProjectId, notebookId: NotebookId): Promise<PublicPublicationPreview> {
		const committed = await this.committed(projectId, notebookId);
		const [entry, pyproject, publication] = await Promise.all([
			this.read(committed.entry),
			committed.pyproject ? this.read(committed.pyproject) : null,
			this.active(projectId, notebookId, 'review'),
		]);
		// Keep only hashes, plus module text within a budget spent in path order so every preview
		// agrees. A module past the budget can still be preselected; its own imports are not followed.
		let scanBudget = MAX_IMPORT_SCAN_BYTES;
		const scanned = new Set(
			committed.extras
				.filter((file) => file.path.endsWith('.py'))
				.filter((file) => {
					if (file.size > scanBudget) return false;
					scanBudget -= file.size;
					return true;
				})
				.map((file) => file.path),
		);
		const extras = await mapWithConcurrency(committed.extras, HASH_CONCURRENCY, async (source) => {
			const { bytes, file } = await this.read(source);
			if (!source.path.endsWith('.py')) return { file, text: null };
			// A module that grew past its listed size would overrun the budget it was given.
			if (!scanned.has(source.path) || bytes.byteLength > source.size) return { file, text: '' };
			try {
				return { file, text: decodeUtf8PreservingBom(bytes, { fatal: true }) };
			} catch {
				return { file, text: '' };
			}
		});
		const modules = new Map(
			extras.flatMap(({ file, text }) => (text === null ? [] : [[file.path, text] as const])),
		);
		const preselected = new Set(
			localImportClosure({ path: entry.path, text: decodeUtf8PreservingBom(entry.bytes) }, modules),
		);
		return {
			version_id: committed.versionId,
			commit: committed.commit,
			saved_at: committed.savedAt,
			entry_notebook: entry.file,
			pyproject: pyproject?.file ?? null,
			files: extras.map(({ file }) => ({ ...file, preselected: preselected.has(file.path) })),
			publication,
		};
	}

	/**
	 * Stages the reviewed version and files as a new immutable publication, then points the
	 * head at it. Any drift from the review is a 409, and a failure before the head moves leaves
	 * the previous publication active.
	 */
	async publish(
		projectId: ProjectId,
		notebookId: NotebookId,
		input: PublishPublicationInput,
		actor: UserId,
		liveIntegrations?: () => Promise<ApprovedIntegration[]>,
	): Promise<{ publication: PublicPublicationManifest; changed: boolean }> {
		const committed = await this.committed(projectId, notebookId);
		if (committed.versionId !== input.version_id) throw drifted('The notebook');
		const expected = new Map<string, string>();
		for (const file of input.files) {
			const problem =
				file.path === committed.entry.path || file.path === 'pyproject.toml'
					? 'is always published'
					: publicPublicationPathProblem(file.path);
			if (problem) throw new ValidationError(`${JSON.stringify(file.path)} ${problem}`);
			if (expected.has(file.path))
				throw new ValidationError(`${JSON.stringify(file.path)} is listed twice`);
			expected.set(file.path, file.sha256);
		}
		const extras = new Map(committed.extras.map((file) => [file.path, file]));
		const sources = [
			committed.entry,
			...(committed.pyproject ? [committed.pyproject] : []),
			...[...expected.keys()].map((path) => {
				const file = extras.get(path);
				if (!file) throw drifted(path);
				return file;
			}),
		];
		if (sources.length > PUBLIC_PUBLICATION_LIMITS.maxFiles)
			throw new ValidationError(
				`A public publication holds at most ${PUBLIC_PUBLICATION_LIMITS.maxFiles} files`,
			);
		// Listed sizes refuse an oversized selection before any bytes are held in memory.
		const listedBytes = [...expected.keys()].reduce(
			(sum, path) => sum + (extras.get(path)?.size ?? 0),
			0,
		);
		if (listedBytes > PUBLIC_PUBLICATION_LIMITS.maxTotalBytes)
			throw new ValidationError(
				`A public publication holds at most ${PUBLIC_PUBLICATION_LIMITS.maxTotalBytes} bytes`,
			);
		const readReviewed = async (source: CommittedFile) => {
			const result = await this.read(source, source.size);
			const want = expected.get(source.path);
			if (want !== undefined && want !== result.file.sha256) throw drifted(source.path);
			return result;
		};
		// An equivalent active publication makes this a retry of its teardown, not a new publish.
		const approved = input.approved_integrations;
		const equivalent = (manifest: PublicPublicationManifest, files: PublicPublicationFile[]) =>
			manifest.approved_integrations?.length === approved.length &&
			approvalsCurrent(approved, manifest.approved_integrations) &&
			manifest.version_id === committed.versionId &&
			manifest.files.length === files.length &&
			files.every((file) =>
				manifest.files.some(
					(candidate) => candidate.path === file.path && candidate.sha256 === file.sha256,
				),
			);
		const assertVersion = async () => {
			if (
				approved.length > 0 &&
				(!liveIntegrations || !approvalsCurrent(approved, await liveIntegrations()))
			)
				throw drifted('Project integrations');
			if ((await this.committed(projectId, notebookId, false)).versionId !== input.version_id)
				throw drifted('The notebook');
		};
		const initial = await readPublicPublicationHead(this.bucket, projectId, notebookId).catch(
			conflictIfCorrupt,
		);
		const active = initial && (await this.manifest(projectId, notebookId, initial.publication_id));
		if (initial && !active) throw new DamagedPublicationError();
		if (
			active &&
			active.version_id === committed.versionId &&
			active.files.length === sources.length &&
			active.files.every(
				(file) =>
					file.path === committed.entry.path ||
					file.path === 'pyproject.toml' ||
					expected.get(file.path) === file.sha256,
			)
		) {
			// A teardown retry must still detect workspace drift, even when staging is unavailable.
			const reviewed = await copyReviewedFiles(
				sources,
				async (source) => (await readReviewed(source)).file,
			);
			if (equivalent(active, reviewed)) {
				await assertVersion();
				return { publication: active, changed: false };
			}
		}

		const nb = paths.project(projectId).notebook(notebookId);
		if ((initial?.publication_id ?? null) !== input.expected_publication_id)
			throw drifted('The publication');
		await assertVersion();
		const publicationId = ulid(this.now());
		const record = nb.publicPublicationRecord(publicationId);
		let committing = false;
		try {
			let totalBytes = 0;
			const files = await copyReviewedFiles(sources, async (source) => {
				const { file, bytes } = await readReviewed(source);
				totalBytes += bytes.byteLength;
				if (totalBytes > PUBLIC_PUBLICATION_LIMITS.maxTotalBytes)
					throw new ValidationError(
						`A public publication holds at most ${PUBLIC_PUBLICATION_LIMITS.maxTotalBytes} bytes`,
					);
				await this.bucket.put(record.file(file.path), bytes, { onlyIfNotExists: true });
				const staged = await this.bucket.get(record.file(file.path));
				if (!staged || (await sha256Hex(await staged.bytes())) !== file.sha256)
					throw new Error(`Staged public publication file ${file.path} did not verify`);
				return file;
			});
			const publication: PublicPublicationManifest = {
				schema_version: 1,
				publication_id: publicationId,
				notebook_id: notebookId,
				version_id: committed.versionId,
				...(committed.commit ? { commit: committed.commit } : {}),
				entry_notebook: committed.entry.path,
				files,
				approved_integrations: approved,
				published_by: actor,
				published_at: new Date(this.now()).toISOString(),
			};
			await this.bucket.put(record.manifest, JSON.stringify(publication), {
				onlyIfNotExists: true,
			});
			const concurrent = await withCasRetry(this.bucket, async (cas) => {
				const object = await this.bucket.get(nb.publicPublication);
				const head = object
					? await readStored(PublicPublicationHeadSchema, object, nb.publicPublication).catch(
							conflictIfCorrupt,
						)
					: null;
				// An earlier attempt's write may have landed even though it reported a conflict, and a
				// later publish may already have replaced it; either way it must not be written again.
				if (
					head?.publication_id === publicationId ||
					head?.previous_publication_id === publicationId
				)
					return null;
				// Checked after reading the head, so a newer publication's ETag fails this write.
				await assertVersion();
				if (head) {
					const current = await this.manifest(projectId, notebookId, head.publication_id);
					if (!current) throw new DamagedPublicationError();
					if (equivalent(current, files)) return current;
				}
				if ((head?.publication_id ?? null) !== input.expected_publication_id)
					throw drifted('The publication');
				const next: PublicPublicationHead = {
					schema_version: 1,
					publication_id: publicationId,
					previous_publication_id: head?.publication_id ?? null,
					updated_at: publication.published_at,
				};
				// Maintenance may reclaim an abandoned staging prefix after this deadline.
				if (this.now() - decodeTime(publicationId) >= PUBLIC_PUBLICATION_RETENTION_MS)
					throw drifted('The publication');
				committing = true;
				await cas.put(
					nb.publicPublication,
					JSON.stringify(next),
					object ? { onlyIfEtagMatches: object.etag } : { onlyIfNotExists: true },
				);
				return null;
			});
			if (concurrent) {
				await deleteByPrefix(this.bucket, record.base).catch(() => {});
				return { publication: concurrent, changed: false };
			}
			return { publication, changed: true };
		} catch (error) {
			// After a commit attempt the head may name this publication, so only age prunes it.
			if (!committing) await deleteByPrefix(this.bucket, record.base).catch(() => {});
			throw error;
		}
	}

	/** Deletes publications other than the active and previous one once they age out. */
	async pruneSuperseded(projectId: ProjectId, notebookId: NotebookId): Promise<number> {
		const nb = paths.project(projectId).notebook(notebookId);
		const cutoff = this.now() - PUBLIC_PUBLICATION_RETENTION_MS;
		const head = await readPublicPublicationHead(this.bucket, projectId, notebookId);
		const keep = new Set([head?.publication_id, head?.previous_publication_id]);
		let checkedSessions = false;
		let pruned = 0;
		for (const prefix of await listAllPrefixes(this.bucket, nb.publicPublicationsPrefix)) {
			const id = prefix.slice(nb.publicPublicationsPrefix.length).replace(/\/$/, '');
			if (!isValid(id) || keep.has(id) || decodeTime(id) > cutoff) continue;
			if (!checkedSessions) {
				for (const session of await this.sessions.listByProject(projectId, notebookId)) {
					if (
						session.audience !== 'public' ||
						(isTerminal(session.status) && (!session.sandbox_id || session.sandbox_reclaimed_at))
					)
						continue;
					// Older sessions carry only a digest of the publication and grants.
					if (!session.public_publication_id) return 0;
					keep.add(session.public_publication_id);
				}
				checkedSessions = true;
			}
			if (keep.has(id)) continue;
			await deleteByPrefix(this.bucket, prefix);
			pruned++;
		}
		return pruned;
	}

	private async read(file: CommittedFile, reservedBytes?: number) {
		const object = await this.bucket.get(file.key);
		if (!object) throw drifted(file.path);
		if (object.size > PUBLIC_PUBLICATION_LIMITS.maxFileBytes)
			throw new ValidationError(
				`${JSON.stringify(file.path)} is larger than ${PUBLIC_PUBLICATION_LIMITS.maxFileBytes} bytes`,
			);
		if (reservedBytes !== undefined && object.size > reservedBytes) throw drifted(file.path);
		const bytes = await object.bytes();
		return {
			path: file.path,
			bytes,
			file: { path: file.path, size_bytes: bytes.byteLength, sha256: await sha256Hex(bytes) },
		};
	}

	/** The committed version's entry notebook, `pyproject.toml`, and publishable workspace files. */
	private async committed(projectId: ProjectId, notebookId: NotebookId, listFiles = true) {
		const nb = paths.project(projectId).notebook(notebookId);
		const [metaObject, sourceObject] = await Promise.all([
			this.bucket.get(nb.meta),
			this.bucket.get(nb.source),
		]);
		if (!metaObject || !sourceObject) throw new NotFoundError('Notebook not found');
		const meta = await readStored(NotebookMetaSchema, metaObject, nb.meta);
		if (meta.status === 'deleted' || meta.preview) throw new NotFoundError('Notebook not found');
		assertNotMoving(meta, notebookId);
		if (meta.security_labels !== undefined)
			throw new ConflictError('Notebooks with security labels cannot be made public');
		const source = await readStored(SourceSchema, sourceObject, nb.source);
		const versionId = source.current_version_id;
		if (!versionId)
			throw new ConflictError('Save or commit a notebook version before publishing it');
		const version = nb.version(versionId);
		const entryPath = workspaceSourcePolicy(source).entryNotebook;
		const entryProblem = publicPublicationPathProblem(entryPath);
		if (entryProblem)
			throw new ConflictError(
				`The entry notebook ${JSON.stringify(entryPath)} ${entryProblem} and cannot be made public`,
			);
		const prefix =
			source.type === 'local'
				? nb.workspaceAt(meta.workspace_generation).workspacePrefix
				: version.workspacePrefix;
		const entry: CommittedFile = {
			path: entryPath,
			key: source.type === 'local' ? version.code : `${prefix}${entryPath}`,
		};
		const pyprojectKey = source.type === 'local' ? version.deps : `${prefix}pyproject.toml`;
		const [versionObject, pyprojectObject, objects] = await Promise.all([
			this.bucket.get(version.meta),
			this.bucket.head(pyprojectKey),
			listFiles ? listAllObjects(this.bucket, prefix) : [],
		]);
		if (!versionObject) throw new NotFoundError(`Notebook version ${versionId} not found`);
		const stored = await readStored(VersionSchema, versionObject, version.meta);
		const extras = objects
			.map((object) => ({ path: object.key.slice(prefix.length), key: object.key, object }))
			.filter(
				({ path, object }) =>
					path !== entryPath &&
					path !== 'pyproject.toml' &&
					object.size <= PUBLIC_PUBLICATION_LIMITS.maxFileBytes &&
					publicPublicationPathProblem(path) === null,
			)
			.map(({ path, key, object }) => ({ path, key, size: object.size }))
			.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
		return {
			versionId,
			commit: stored.commit ?? null,
			savedAt: stored.saved_at,
			entry,
			pyproject: pyprojectObject
				? { path: 'pyproject.toml', key: pyprojectKey, size: pyprojectObject.size }
				: null,
			extras,
		};
	}
}
