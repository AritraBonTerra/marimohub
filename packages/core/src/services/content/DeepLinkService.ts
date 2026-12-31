import { readNotebookMove } from './notebookMoveRecord';
import { ulid } from 'ulidx';
import type { Bucket } from '../../ports/bucket';
import type { Metrics } from '../../ports/metrics';
import { noopMetrics } from '../../ports/metrics';
import {
	DeepLinkCandidatesSchema,
	DeepLinkRecordSchema,
	DeepLinkSlugSchema,
	isPublicDeepLink,
} from '../../deepLinks';
import type { DeepLink, DeepLinkAccess, DeepLinkTarget } from '../../deepLinks';
import { ConflictError, NotFoundError, ValidationError } from '../../errors';
import { NotebookId } from '../../ids';
import type { ProjectId, UserId } from '../../ids';
import { paths } from '../../paths';
import { NotebookMetaSchema, ProjectSchema, readStored } from '../../schema';
import { BUCKET_SCAN_CONCURRENCY } from '../../constants';
import { mapWithConcurrency } from '../../concurrency';
import { sha256Hex } from '../../internal/sha256';
import { putIfAbsent, withCasRetry } from '../catalog/cas';
import { listAllKeys, listAllPrefixes } from '../catalog/storage';
import { PublicPublicationService, readPublicPublicationHead } from './PublicPublicationService';

type Candidate = Pick<DeepLink, 'slug' | 'registration_id'>;

function sameTarget(a: DeepLinkTarget, b: DeepLinkTarget): boolean {
	return a.kind === b.kind && a.project_id === b.project_id && a.notebook_id === b.notebook_id;
}

// Every public access change issues a new grant, so the grant identifies the whole state.
function sameAccess(a: DeepLinkAccess, b: DeepLinkAccess): boolean {
	return a.mode === b.mode && a.grant_id === b.grant_id;
}

export class DeepLinkService {
	async moveNotebook(
		source: ProjectId,
		destination: ProjectId,
		nid: NotebookId,
		bucket = this.bucket,
	): Promise<void> {
		const target = { kind: 'app', project_id: source, notebook_id: nid } as const;
		for (const { slug } of await this.list(target, 'move')) {
			await withCasRetry(bucket, async (cas) => {
				const current = await this.read(slug);
				if (
					!current ||
					'released' in current.record ||
					current.record.target.project_id !== source ||
					current.record.target.notebook_id !== nid
				)
					return;
				await this.index(
					{ ...current.record, target: { ...target, project_id: destination } },
					bucket,
				);
				await cas.put(
					paths.deepLink(slug),
					JSON.stringify({
						...current.record,
						// Cross-project moves always demote public links so destination managers must re-consent.
						access: { mode: 'inherit' },
						target: { ...current.record.target, project_id: destination },
					}),
					{ onlyIfEtagMatches: current.etag },
				);
			});
		}
	}

	constructor(
		private readonly bucket: Bucket,
		private readonly metrics: Metrics = noopMetrics,
	) {}

	private slug(value: string): string {
		const result = DeepLinkSlugSchema.safeParse(value);
		if (!result.success)
			throw new ValidationError(
				'Use 1–63 characters: lowercase letters, digits, or hyphens in slash-separated segments. Start and end each segment with a letter or digit.',
			);
		return result.data;
	}

	private async read(slug: string) {
		const key = paths.deepLink(this.slug(slug));
		const object = await this.bucket.get(key);
		if (!object) return null;
		return { record: await readStored(DeepLinkRecordSchema, object, key), etag: object.etag };
	}

	private async targetExists(target: DeepLinkTarget, registering = false): Promise<boolean> {
		const projectKey = paths.project(target.project_id).meta;
		const notebookKey = paths.project(target.project_id).notebook(target.notebook_id).meta;
		const [project, notebook] = await Promise.all([
			this.bucket.get(projectKey),
			this.bucket.get(notebookKey),
		]);
		if (!project || !notebook) return false;
		const [projectMeta, notebookMeta] = await Promise.all([
			readStored(ProjectSchema, project, projectKey),
			readStored(NotebookMetaSchema, notebook, notebookKey),
		]);
		if (registering && notebookMeta.move_id) return false;
		return projectMeta.status !== 'deleted' && notebookMeta.status !== 'deleted';
	}

	async resolve(slug: string): Promise<DeepLink> {
		const started = Date.now();
		try {
			const current = await this.read(slug);
			if (
				!current ||
				'released' in current.record ||
				!(await this.targetExists(current.record.target))
			) {
				throw new NotFoundError('App link not found');
			}
			return current.record;
		} catch (error) {
			this.metrics.increment('deep_links.resolve_errors', 1, {
				kind: error instanceof NotFoundError ? 'not_found' : 'error',
			});
			throw error;
		} finally {
			this.metrics.histogram?.('deep_links.resolve_latency_ms', Date.now() - started);
		}
	}

	async resolvePublic(
		slug: string,
	): Promise<DeepLink & { access: DeepLinkAccess & { mode: 'public' } }> {
		const link = await this.resolve(slug);
		if (!isPublicDeepLink(link)) throw new NotFoundError('App link not found');
		return link;
	}

	async setAccess(
		slug: string,
		target: DeepLinkTarget,
		registrationId: string,
		input: {
			mode: 'inherit' | 'public';
			expected_grant_id: string | null;
			approvedIntegrations?: boolean;
		},
		actor: UserId,
	): Promise<{ link: DeepLink; changed: boolean }> {
		const canonical = this.slug(slug);
		return withCasRetry(this.bucket, async (cas) => {
			const current = await this.read(canonical);
			if (!current || 'released' in current.record || !sameTarget(current.record.target, target)) {
				throw new NotFoundError('App link not found');
			}
			if (current.record.registration_id !== registrationId) {
				throw new ConflictError('App link registration has changed; refresh and try again');
			}
			if ((current.record.access.grant_id ?? null) !== input.expected_grant_id)
				throw new ConflictError('App link access changed. Refresh and try again.');
			const wasPublic = current.record.access.mode === 'public';
			if (input.mode === 'inherit') {
				if (!wasPublic) return { link: current.record, changed: false };
				const next: DeepLink = {
					...current.record,
					access: { mode: 'inherit' },
				};
				await cas.put(paths.deepLink(canonical), JSON.stringify(next), {
					onlyIfEtagMatches: current.etag,
				});
				return { link: next, changed: true };
			}
			if (wasPublic) {
				return { link: current.record, changed: false };
			}
			const nextAccess: DeepLinkAccess = {
				mode: 'public',
				grant_id: ulid(),
				...(input.approvedIntegrations && { allow_project_integrations: true }),
				enabled_by: actor,
				enabled_at: new Date().toISOString(),
			};
			const next: DeepLink = {
				...current.record,
				access: nextAccess,
			};
			await cas.put(paths.deepLink(canonical), JSON.stringify(next), {
				onlyIfEtagMatches: current.etag,
			});
			return { link: next, changed: true };
		});
	}

	// Older hubs only read the grant boolean. Keep the grant ID stable across publication retries.
	async syncPublicationHints(target: DeepLinkTarget, publications: PublicPublicationService) {
		const links = (await this.list(target, 'reconcile')).filter(isPublicDeepLink);
		await mapWithConcurrency(links, BUCKET_SCAN_CONCURRENCY, async (link) => {
			await withCasRetry(this.bucket, async (cas) => {
				const current = await this.read(link.slug);
				if (
					!current ||
					'released' in current.record ||
					!isPublicDeepLink(current.record) ||
					current.record.access.grant_id !== link.access.grant_id
				)
					return;
				const publication = await publications.active(target.project_id, target.notebook_id);
				if (!publication?.approved_integrations) return;
				const enabled = publication.approved_integrations.length > 0;
				if (!!current.record.access.allow_project_integrations === enabled) return;
				current.record.access.allow_project_integrations = enabled;
				await cas.put(paths.deepLink(link.slug), JSON.stringify(current.record), {
					onlyIfEtagMatches: current.etag,
				});
			});
		});
	}

	async downgradeNotebookPublicLinks(
		projectId: ProjectId,
		notebookId: NotebookId,
	): Promise<number> {
		const target: DeepLinkTarget = { kind: 'app', project_id: projectId, notebook_id: notebookId };
		const links = await this.list(target, 'reconcile');
		let downgraded = 0;
		await mapWithConcurrency(links, BUCKET_SCAN_CONCURRENCY, async (link) => {
			if (link.access.mode !== 'public') return;
			await withCasRetry(this.bucket, async (cas) => {
				const current = await this.read(link.slug);
				if (
					!current ||
					'released' in current.record ||
					current.record.registration_id !== link.registration_id ||
					!sameTarget(current.record.target, target) ||
					current.record.access.mode !== 'public'
				) {
					return;
				}
				const next: DeepLink = { ...current.record, access: { mode: 'inherit' } };
				await cas.put(paths.deepLink(link.slug), JSON.stringify(next), {
					onlyIfEtagMatches: current.etag,
				});
				downgraded++;
			});
		});
		return downgraded;
	}

	async downgradeProjectPublicLinks(projectId: ProjectId): Promise<NotebookId[]> {
		const prefix = `${paths.project(projectId).meta.replace(/project\.json$/, '')}notebooks/`;
		const notebooks = await listAllPrefixes(this.bucket, prefix);
		const affected: NotebookId[] = [];
		await mapWithConcurrency(notebooks, BUCKET_SCAN_CONCURRENCY, async (key) => {
			const id = key.slice(prefix.length).replace(/\/$/, '');
			if (!NotebookId.is(id)) return;
			const count = await this.downgradeNotebookPublicLinks(projectId, id);
			if (count > 0) affected.push(id);
		});
		return affected;
	}

	/**
	 * Identifies who the notebook is public to and which publication they see, or null when no
	 * link is public. Every change to a public link or to the publication head changes it,
	 * atomically with that record.
	 */
	async publicAccessState(
		projectId: ProjectId,
		notebookId: NotebookId,
		expectedPublication?: string,
		mode: 'indexed' | 'reconcile' = 'reconcile',
	): Promise<string | null> {
		return (
			(await this.publicAccessSnapshot(projectId, notebookId, expectedPublication, undefined, mode))
				?.state ?? null
		);
	}
	async publicAccessSnapshot(
		projectId: ProjectId,
		notebookId: NotebookId,
		expectedPublication?: string,
		requiredGrant?: string,
		mode: 'indexed' | 'reconcile' = requiredGrant ? 'indexed' : 'reconcile',
	) {
		const [links, publication] = await Promise.all([
			this.list({ kind: 'app', project_id: projectId, notebook_id: notebookId }, mode),
			readPublicPublicationHead(this.bucket, projectId, notebookId),
		]);
		let publicLinks = links.filter(isPublicDeepLink);
		// Older writers can reclaim a slug without changing its original marker.
		if (requiredGrant && !publicLinks.some((link) => link.access.grant_id === requiredGrant))
			publicLinks = (
				await this.list(
					{ kind: 'app', project_id: projectId, notebook_id: notebookId },
					'reconcile',
				)
			).filter(isPublicDeepLink);
		const grants = publicLinks.map((link) => link.access.grant_id).sort();
		if (expectedPublication && publication?.publication_id !== expectedPublication)
			throw new ConflictError('Public publication changed. Retry shortly.');
		if (grants.length === 0) return null;
		const state = await sha256Hex(
			[...grants, ...(publication ? [`publication:${publication.publication_id}`] : [])].join('\n'),
		);
		return { state, links: publicLinks };
	}

	async register(slug: string, target: DeepLinkTarget, actor: UserId): Promise<DeepLink> {
		this.slug(slug);
		if (!(await this.targetExists(target, true))) throw new NotFoundError('Notebook not found');
		const next: DeepLink = {
			schema_version: 1,
			registration_id: ulid(),
			slug,
			target,
			access: { mode: 'inherit' },
			created_by: actor,
			created_at: new Date().toISOString(),
		};
		const link = await withCasRetry(
			this.bucket,
			async (cas) => {
				const current = await this.read(slug);
				if (current && !('released' in current.record)) {
					if (sameTarget(current.record.target, target)) {
						await this.index(current.record);
						return current.record;
					}
					if (await this.targetExists(current.record.target)) {
						this.metrics.increment('deep_links.registration_conflicts');
						throw new ConflictError('This app slug is already registered');
					}
				}
				await this.index(next);
				await cas.put(
					paths.deepLink(slug),
					JSON.stringify(next),
					current ? { onlyIfEtagMatches: current.etag } : { onlyIfNotExists: true },
				);
				return next;
			},
			{ onConflict: () => this.metrics.increment('deep_links.registration_conflicts') },
		);
		if (!(await this.targetExists(target, true))) {
			if (link.registration_id === next.registration_id)
				await this.release(slug, target, link.registration_id);
			throw new NotFoundError('Notebook not found');
		}
		return link;
	}

	/**
	 * Moves a link to a new slug with the same access; a public link gets a fresh grant. The new
	 * slug stays private until the old grant has been released. A crash can leave both private.
	 * `allowPublic` is the caller's authorization to issue a public grant; a link that became
	 * public without it is a conflict.
	 */
	async rename(
		slug: string,
		newSlug: string,
		target: DeepLinkTarget,
		registrationId: string,
		{ actor, allowPublic }: { actor: UserId; allowPublic: boolean },
	): Promise<DeepLink> {
		const from = this.slug(slug);
		const to = this.slug(newSlug);
		const current = await this.read(from);
		if (!current || 'released' in current.record || !sameTarget(current.record.target, target)) {
			throw new NotFoundError('App link not found');
		}
		const old = current.record;
		if (old.registration_id !== registrationId || (isPublicDeepLink(old) && !allowPublic)) {
			throw new ConflictError('App link has changed; refresh and try again');
		}
		if (from === to) return old;
		const next: DeepLink = {
			...old,
			registration_id: ulid(),
			slug: to,
			access: { mode: 'inherit' },
		};
		await withCasRetry(
			this.bucket,
			async (cas) => {
				const held = await this.read(to);
				if (
					held &&
					!('released' in held.record) &&
					(sameTarget(held.record.target, target) || (await this.targetExists(held.record.target)))
				) {
					this.metrics.increment('deep_links.registration_conflicts');
					throw new ConflictError('This app slug is already registered');
				}
				await this.index(next);
				await cas.put(
					paths.deepLink(to),
					JSON.stringify(next),
					held ? { onlyIfEtagMatches: held.etag } : { onlyIfNotExists: true },
				);
			},
			{ onConflict: () => this.metrics.increment('deep_links.registration_conflicts') },
		);
		const destination = await this.read(to);
		if (
			!destination ||
			'released' in destination.record ||
			destination.record.registration_id !== next.registration_id ||
			destination.record.access.mode !== 'inherit'
		)
			throw new ConflictError('Destination changed');
		const released = await withCasRetry(this.bucket, async (cas) => {
			const latest = await this.read(from);
			// A removal, replacement or concurrent rename of the source wins: keeping this attempt's
			// destination would preserve access the owner just withdrew.
			if (
				!latest ||
				'released' in latest.record ||
				latest.record.registration_id !== registrationId ||
				!sameTarget(latest.record.target, target)
			)
				return false;
			// An access change during the rename must not be lost or, worse, undone on the new slug.
			if (!sameAccess(latest.record.access, old.access)) return false;
			await cas.put(
				paths.deepLink(from),
				JSON.stringify({ schema_version: 1, released: true, registration_id: registrationId }),
				{ onlyIfEtagMatches: latest.etag },
			);
			return true;
		});
		if (released) await this.unindex(target, from, registrationId);
		if (!released || !(await this.targetExists(target))) {
			await this.release(to, target, next.registration_id);
			if (!released) throw new ConflictError('App link has changed; refresh and try again');
			throw new NotFoundError('Notebook not found');
		}
		if (isPublicDeepLink(old)) {
			const grant = ulid();
			await new PublicPublicationService(this.bucket).transferLegacyGrant(
				target.project_id,
				target.notebook_id,
				old.access.grant_id,
				grant,
			);
			next.access = {
				mode: 'public',
				grant_id: grant,
				allow_project_integrations: old.access.allow_project_integrations,
				enabled_by: actor,
				enabled_at: new Date().toISOString(),
			};
			await withCasRetry(this.bucket, async (cas) => {
				const held = await this.read(to);
				if (held?.etag !== destination.etag) throw new ConflictError('Destination changed');
				await cas.put(paths.deepLink(to), JSON.stringify(next), {
					onlyIfEtagMatches: destination.etag,
				});
			});
		}
		return next;
	}

	async release(slug: string, target: DeepLinkTarget, registrationId: string): Promise<boolean> {
		const retire = await withCasRetry(this.bucket, async (cas) => {
			const current = await this.read(slug);
			if (!current || 'released' in current.record) return true;
			if (
				current.record.registration_id !== registrationId ||
				!sameTarget(current.record.target, target)
			)
				return true;
			// Keep a unique free marker: an unconditional DELETE could erase a replacement owner.
			await cas.put(
				paths.deepLink(slug),
				JSON.stringify({ schema_version: 1, released: true, registration_id: registrationId }),
				{ onlyIfEtagMatches: current.etag },
			);
			return isPublicDeepLink(current.record);
		});
		await this.unindex(target, slug, registrationId);
		return retire;
	}

	private async index({ target, slug, registration_id }: DeepLink, bucket = this.bucket) {
		// Both indexes precede the global claim so a crash cannot hide a registration on rollback.
		const nb = paths.project(target.project_id).notebook(target.notebook_id);
		await putIfAbsent(bucket, nb.deepLinkIndex(slug), '');
		await this.updateCandidates(
			target,
			(entries) => {
				if (
					entries.some((entry) => entry.registration_id === registration_id && entry.slug === slug)
				)
					return entries;
				return [...entries, { slug, registration_id }];
			},
			bucket,
		);
	}

	private async unindex(target: DeepLinkTarget, slug: string, id: string) {
		// A delayed release must never remove a replacement registration.
		// The global release already took effect. A stale candidate must not block retirement.
		await this.updateCandidates(target, (entries) => {
			const next = entries.filter((entry) => entry.slug !== slug || entry.registration_id !== id);
			return next.length === entries.length ? entries : next;
		}).catch(() => this.metrics.increment('deep_links.index_cleanup_errors'));
	}

	private async updateCandidates(
		target: DeepLinkTarget,
		update: (entries: Candidate[]) => Candidate[],
		bucket = this.bucket,
	) {
		const key = paths.project(target.project_id).notebook(target.notebook_id).deepLinkCandidates;
		return withCasRetry(bucket, async (cas) => {
			const object = await bucket.get(key);
			const index = object
				? await readStored(DeepLinkCandidatesSchema, object, key)
				: { entries: [], inactive: [] };
			const entries = update(index.entries);
			if (entries === index.entries) return;
			const live = new Set(entries.map((entry) => entry.slug));
			const inactive = [
				...new Set([...(index.inactive ?? []), ...index.entries.map((entry) => entry.slug)]),
			].filter((slug) => !live.has(slug));
			await cas.put(
				key,
				JSON.stringify({ schema_version: 1, entries, inactive }),
				object ? { onlyIfEtagMatches: object.etag } : { onlyIfNotExists: true },
			);
		});
	}

	async list(
		target: DeepLinkTarget,
		mode: 'indexed' | 'reconcile' | 'move' = 'indexed',
	): Promise<DeepLink[]> {
		const nb = paths.project(target.project_id).notebook(target.notebook_id);
		const key = nb.deepLinkCandidates;
		return withCasRetry(this.bucket, async (cas) => {
			const object = await this.bucket.get(key);
			const index = object ? await readStored(DeepLinkCandidatesSchema, object, key) : null;
			const inactive = new Set(index?.inactive);
			const entries = index?.entries ?? [];
			const known = new Set(entries.map((entry) => entry.slug));
			const slugs = new Set(known);
			for (const marker of await listAllKeys(this.bucket, nb.deepLinksPrefix)) {
				const slug = marker.slice(nb.deepLinksPrefix.length).replace(/\.json$/, '');
				if (mode !== 'indexed' || !inactive.has(slug)) slugs.add(slug);
			}
			const additions: Candidate[] = [];
			const links = await mapWithConcurrency(
				[...slugs].sort(),
				BUCKET_SCAN_CONCURRENCY,
				async (slug) => {
					const current = await this.read(slug);
					// A marker can precede its first global claim. Retry absent records on the next list.
					if (!current) return null;
					if ('released' in current.record || !sameTarget(current.record.target, target)) {
						if (!known.has(slug)) inactive.add(slug);
						return null;
					}
					if (!known.has(slug)) {
						additions.push({ slug, registration_id: current.record.registration_id });
						inactive.delete(slug);
					}
					return current.record;
				},
			);
			if (
				mode !== 'move' &&
				(additions.length > 0 || inactive.size !== (index?.inactive?.length ?? 0)) &&
				(object || (await this.targetExists(target)))
			) {
				await cas.put(
					key,
					JSON.stringify({
						schema_version: 1,
						entries: [...entries, ...additions],
						inactive: [...inactive],
					}),
					object ? { onlyIfEtagMatches: object.etag } : { onlyIfNotExists: true },
				);
			}
			return links.filter((link) => link !== null);
		});
	}

	async releaseNotebook(projectId: ProjectId, notebookId: NotebookId): Promise<void> {
		const target: DeepLinkTarget = { kind: 'app', project_id: projectId, notebook_id: notebookId };
		const links = await this.list(target, 'reconcile');
		await mapWithConcurrency(links, BUCKET_SCAN_CONCURRENCY, (link) =>
			this.release(link.slug, target, link.registration_id),
		);
	}

	async releaseProject(projectId: ProjectId): Promise<void> {
		const prefix = `${paths.project(projectId).meta.replace(/project\.json$/, '')}notebooks/`;
		const notebooks = await listAllPrefixes(this.bucket, prefix);
		await mapWithConcurrency(notebooks, BUCKET_SCAN_CONCURRENCY, async (key) => {
			const id = key.slice(prefix.length).replace(/\/$/, '');
			if (!NotebookId.is(id)) return;
			const record = await readNotebookMove(this.bucket, paths.notebookMove(id));
			if (record?.move.phase === 'published' && record.move.source === projectId) {
				await this.moveNotebook(projectId, record.move.destination, id);
				return;
			}
			await this.releaseNotebook(projectId, id);
		});
	}
}
