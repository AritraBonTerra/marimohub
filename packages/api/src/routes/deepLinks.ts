import { publicationPolicy, readPublicAccess, reviewIntegrations } from '../publicAccess';
import { ulidString } from '@marimo-hub/core/string-formats';
import { createRoute, z } from '@hono/zod-openapi';
import {
	ConflictError,
	DeepLinkSchema,
	DeepLinkSlugSchema,
	NotFoundError,
	PUBLIC_PUBLICATION_LIMITS,
	PublicPublicationFileSchema,
	ApprovedIntegrationSchema,
	PublicPublicationManifestSchema,
	publicationVersionSavedAt,
	TeardownIncompleteError,
	ValidationError,
} from '@marimo-hub/core';
import type { DeepLink, NotebookId, ProjectId } from '@marimo-hub/core';
import type { Context } from 'hono';
import type { HonoEnv } from '../context';
import { describeError, logEvent } from '../log';
import {
	assertProjectRole,
	assertSessionAuthenticated,
	authorizationService,
	commonErrors,
	createApp,
	errorResponses,
	jsonBody,
	jsonContent,
	loadAuthorizedNotebookMeta,
	loadVisibleProject,
	loadSessionProject,
	NotebookIdParam,
	retirePublicApps,
	SESSION_ONLY_SECURITY,
} from '../shared';
import { AppSummarySchema, appSummary } from './apps';

const SlugParam = z.object({ slug: DeepLinkSlugSchema });
const LinkSchema = z.strictObject(DeepLinkSchema.shape).openapi('DeepLink');
const LinkResponse = z.object({ success: z.literal(true), data: LinkSchema });
const errors = { ...commonErrors(), ...errorResponses(403, 404, 409, 422) };
const notebookPath = '/projects/{pid}/notebooks/{nid}/deep-links';
const RegisterAccessSchema = z.strictObject({ mode: z.literal('inherit') });
const UpdateAccessBodySchema = z.strictObject({
	registration_id: ulidString(),
	expected_grant_id: ulidString().nullable(),
	access: z.strictObject({ mode: z.enum(['inherit', 'public']) }),
});

const PublicationFileSchema = z.strictObject(PublicPublicationFileSchema.shape);
const PublicationSchema = z.strictObject(
	PublicPublicationManifestSchema.omit({ schema_version: true }).shape,
);
const PublishPreviewSchema = z
	.strictObject({
		integrations: z.array(ApprovedIntegrationSchema),
		integrations_blocked: z.boolean().optional(),
		version_id: z.string(),
		commit: z.string().nullable().describe('The Git commit of the version, for synced notebooks.'),
		saved_at: z.string(),
		entry_notebook: PublicationFileSchema,
		pyproject: PublicationFileSchema.nullable(),
		files: z
			.array(z.strictObject({ ...PublicationFileSchema.shape, preselected: z.boolean() }))
			.describe(
				'Workspace files that may be published. Local modules the entry notebook imports are preselected.',
			),
		publication: PublicationSchema.nullable().describe('The active publication, if any.'),
		limits: z.strictObject({
			max_files: z.number().int(),
			max_file_bytes: z.number().int(),
			max_total_bytes: z.number().int(),
		}),
	})
	.openapi('PublicPublishPreview');
const PublishBodySchema = z.strictObject({
	expected_publication_id: ulidString().nullable(),
	approved_integrations: z.array(ApprovedIntegrationSchema),
	version_id: z.string().min(1),
	files: z
		.array(z.strictObject({ path: z.string().min(1), sha256: z.string().regex(/^[0-9a-f]{64}$/) }))
		.max(PUBLIC_PUBLICATION_LIMITS.maxFiles)
		.default([])
		.describe(
			'The extra workspace files to publish, exactly as reviewed. The entry notebook and `pyproject.toml` are always published.',
		),
});

const publishPreview = createRoute({
	method: 'get',
	path: `${notebookPath}/publish-preview`,
	operationId: 'deep-links.publishPreview',
	tags: ['App links'],
	summary: 'Review what a public publication of the notebook would contain',
	description:
		'Returns the committed version, its entry notebook and `pyproject.toml`, and the workspace files that may be published, with sizes and SHA-256 digests. Hidden, cache, and generated paths are never listed. Requires a browser session and the `deep-link.publish` permission.',
	security: SESSION_ONLY_SECURITY,
	request: { params: NotebookIdParam },
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: PublishPreviewSchema }),
			'Publication preview',
		),
		...errors,
	},
});
const activePublication = createRoute({
	method: 'get',
	path: `${notebookPath}/publication`,
	operationId: 'deep-links.publication',
	tags: ['App links'],
	summary: 'Get the publication the notebook’s public links serve',
	description:
		'Returns the active publication, or null before the notebook is first published. Requires a browser session and the `deep-link.publish` permission.',
	security: SESSION_ONLY_SECURITY,
	request: { params: NotebookIdParam },
	responses: {
		200: jsonContent(
			z.object({
				success: z.literal(true),
				data: z
					.strictObject({ ...PublicationSchema.shape, version_saved_at: z.string() })
					.nullable(),
			}),
			'Active publication',
		),
		...errors,
	},
});
const publish = createRoute({
	method: 'post',
	path: `${notebookPath}/publication`,
	operationId: 'deep-links.publish',
	tags: ['App links'],
	summary: 'Publish the reviewed notebook version and files for public app links',
	description:
		'Copies the reviewed version and files into a new immutable publication for the notebook’s public links. A 409 leaves the active publication unchanged. Review changed inputs again. A damaged stored publication requires operator repair. Publishing stops every public sandbox of the notebook. A 503 `TEARDOWN_INCOMPLETE` means the publication is active but some sandboxes are still stopping. Repeating the same request retries the teardown without publishing again.',
	security: SESSION_ONLY_SECURITY,
	request: { params: NotebookIdParam, body: jsonBody(PublishBodySchema) },
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: PublicationSchema }),
			'Active publication',
		),
		...errors,
	},
});

/** The checks shared by every request that exposes the notebook to anonymous visitors. */
async function authorizePublish(
	c: Context<HonoEnv>,
	pid: ProjectId,
	nid: NotebookId,
	action: string,
): Promise<void> {
	const deps = c.get('deps');
	const user = c.get('user');
	assertSessionAuthenticated(c, action);
	if (!deps.publicApps) {
		throw new ValidationError('Public app links are disabled on this deployment');
	}
	const project = await assertProjectRole(
		deps.services.projects,
		pid,
		user,
		'deep-link.publish',
		deps,
	);
	const meta = await loadAuthorizedNotebookMeta(deps, project, nid, user, 'deep-link.publish');
	if (meta.preview) throw new NotFoundError('Notebook not found');
	if (project.security_labels !== undefined || meta.security_labels !== undefined) {
		throw new ConflictError('Notebooks or projects with security labels cannot be made public');
	}
}

/**
 * Labels applied after the authorization check can downgrade links before this grant exists.
 * Reading them again after the grant is written means one side always sees the other.
 */
async function revokeIfLabeled(
	c: Context<HonoEnv>,
	pid: ProjectId,
	nid: NotebookId,
	link: DeepLink,
	/** Set for newly public URLs only: a failed read must not take existing links offline. */
	{ revokeUnverified }: { revokeUnverified: boolean },
): Promise<void> {
	const deps = c.get('deps');
	const revoke = async () => {
		await deps.services.deepLinks
			.setAccess(
				link.slug,
				link.target,
				link.registration_id,
				{ mode: 'inherit', expected_grant_id: link.access.grant_id ?? null },
				c.get('user').id,
			)
			.catch((error: unknown) => {
				// The label change already downgraded or replaced this grant.
				if (!(error instanceof ConflictError || error instanceof NotFoundError)) throw error;
			});
	};
	// Bypass the request memo, which still holds the records read before the grant.
	const [project, meta] = await Promise.all([
		deps.services.projects.getProject(pid, { consistency: 'validated' }),
		deps.services.notebooks.getNotebookMeta(pid, nid, { consistency: 'validated' }),
	]).catch(async (error: unknown) => {
		if (revokeUnverified) await revoke().catch(() => {});
		// The access change is already saved, so sandboxes from before it must still stop.
		await retirePublicApps(deps, pid, { nid, requestId: c.get('requestId') }).catch(() => {});
		throw error;
	});
	if (project.security_labels === undefined && meta.security_labels === undefined) return;
	await revoke();
	await retirePublicApps(deps, pid, { nid, requestId: c.get('requestId') });
	throw new ConflictError('Notebooks or projects with security labels cannot be made public');
}

const resolve = createRoute({
	method: 'get',
	path: '/deep-links/{slug}',
	operationId: 'deep-links.resolve',
	tags: ['App links'],
	summary: 'Resolve an app link using notebook permissions',
	request: { params: SlugParam },
	responses: {
		200: jsonContent(
			z.object({
				success: z.literal(true),
				// NotebookApp is a shared component, so the `app` note lives on this inline object.
				data: z
					.strictObject({ ...LinkSchema.shape, app: AppSummarySchema })
					.describe(
						'The app link. `app` is the app summary for the link target. App users and callers whose token grants `app.read` need `app.read` on the project and notebook; other callers need `project.read`.',
					),
			}),
			'Authorized app link',
		),
		...errors,
	},
});
const list = createRoute({
	method: 'get',
	path: notebookPath,
	operationId: 'deep-links.list',
	tags: ['App links'],
	summary: 'List notebook app links',
	request: { params: NotebookIdParam },
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: z.array(LinkSchema) }),
			'App links',
		),
		...errors,
	},
});
const register = createRoute({
	method: 'post',
	path: notebookPath,
	operationId: 'deep-links.register',
	tags: ['App links'],
	summary: 'Register a globally unique app slug',
	request: {
		params: NotebookIdParam,
		body: jsonBody(
			z.strictObject({
				slug: DeepLinkSlugSchema,
				kind: z.literal('app').default('app'),
				access: RegisterAccessSchema.default({ mode: 'inherit' }),
			}),
		),
	},
	responses: {
		200: jsonContent(LinkResponse, 'New or existing app link for this notebook'),
		...errors,
	},
});
const updateAccess = createRoute({
	method: 'patch',
	path: `${notebookPath}/{slug}`,
	operationId: 'deep-links.updateAccess',
	tags: ['App links'],
	summary: 'Enable or disable public access for an app link',
	description:
		'Enabling public access requires a browser session, the `deep-link.publish` permission, a notebook without security labels, and a publication (`POST …/deep-links/publication`); a 409 means there is no publication or the reviewed grant has changed. Every change stops the public sandboxes the notebook’s new public access does not cover, which disconnects their visitors on any of its links. A 503 `TEARDOWN_INCOMPLETE` means the change is saved but some sandboxes are still stopping. Refresh the link and retry with its current grant ID.',
	security: SESSION_ONLY_SECURITY,
	request: {
		params: NotebookIdParam.extend(SlugParam.shape),
		body: jsonBody(UpdateAccessBodySchema),
	},
	responses: {
		200: jsonContent(LinkResponse, 'Updated app link'),
		...errors,
	},
});
const release = createRoute({
	method: 'delete',
	path: `${notebookPath}/{slug}`,
	operationId: 'deep-links.release',
	tags: ['App links'],
	summary: 'Release an app slug for immediate reuse',
	description:
		'Releases the slug only when the notebook and registration ID match. The slug is immediately available for reuse. Old shared URLs can then open another notebook. Authenticated app sessions and notebook permissions stay unchanged. Removing a public link stops the public sandboxes the notebook’s remaining public access does not cover, which disconnects their visitors on any of its links. A 503 `TEARDOWN_INCOMPLETE` means the link is removed but some sandboxes are still stopping. Repeat the request to retry.',
	request: {
		params: NotebookIdParam.extend(SlugParam.shape),
		query: z.object({ registration_id: ulidString() }),
	},
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: z.null() }),
			'Registration released, absent, or replaced',
		),
		...errors,
	},
});

const rename = createRoute({
	method: 'post',
	path: `${notebookPath}/{slug}/rename`,
	operationId: 'deep-links.rename',
	tags: ['App links'],
	summary: 'Move an app link to a new slug',
	description:
		'Claims the new slug privately and releases the old slug before restoring public access. Old URLs stop working. A 409 means the new slug is taken or the link changed since the caller read it. Renaming a public link requires a browser session and the `deep-link.publish` permission; it issues a new public grant, which stops every public sandbox of the notebook. A 503 `TEARDOWN_INCOMPLETE` means the rename is saved but some sandboxes are still stopping. Repeat the request under the new slug to retry.',
	request: {
		params: NotebookIdParam.extend(SlugParam.shape),
		body: jsonBody(z.strictObject({ registration_id: ulidString(), new_slug: DeepLinkSlugSchema })),
	},
	responses: {
		200: jsonContent(LinkResponse, 'Renamed app link'),
		...errors,
	},
});

function withoutSchemaVersion<T extends { schema_version: number }>({
	schema_version: _schema_version,
	...rest
}: T) {
	return rest;
}

const app = createApp();
// Proxies can decode %2F before routing; OpenAPI still describes one slug parameter.
app.openAPIRegistry.registerPath(resolve);
app.openAPIRegistry.registerPath(updateAccess);
app.openAPIRegistry.registerPath(release);
app.openAPIRegistry.registerPath(rename);
app.openapi({ ...resolve, path: '/deep-links/:slug{[\\s\\S]+}', hide: true }, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const link = await deps.services.deepLinks.resolve(c.req.valid('param').slug);
	const project = await loadSessionProject(
		deps.services.projects,
		link.target.project_id,
		user,
		deps,
	);
	const meta = await loadAuthorizedNotebookMeta(
		deps,
		project,
		link.target.notebook_id,
		user,
		authorizationService(deps).appReadAction(user, project),
	);
	return c.json(
		{
			success: true as const,
			data: {
				...link,
				app: await appSummary(deps, user, project, meta, meta.security_labels ?? null),
			},
		},
		200,
	);
});
app.openapi(list, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { pid, nid } = c.req.valid('param');
	const project = await loadVisibleProject(deps.services.projects, pid, user, deps);
	await loadAuthorizedNotebookMeta(deps, project, nid, user, 'project.read');
	return c.json(
		{
			success: true as const,
			data: await deps.services.deepLinks.list(
				{ kind: 'app', project_id: pid, notebook_id: nid },
				'reconcile',
			),
		},
		200,
	);
});
app.openapi(register, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { pid, nid } = c.req.valid('param');
	const project = await assertProjectRole(
		deps.services.projects,
		pid,
		user,
		'deep-link.manage',
		deps,
	);
	await loadAuthorizedNotebookMeta(deps, project, nid, user, 'deep-link.manage');
	const link = await deps.services.deepLinks.register(
		c.req.valid('json').slug,
		{ kind: 'app', project_id: pid, notebook_id: nid },
		user.id,
	);
	return c.json({ success: true as const, data: link }, 200);
});
app.openapi(
	{ ...updateAccess, path: `${notebookPath}/:slug{[\\s\\S]+}`, hide: true },
	async (c) => {
		const deps = c.get('deps');
		const user = c.get('user');
		const { pid, nid, slug } = c.req.valid('param');
		const body = c.req.valid('json');
		const target = { kind: 'app' as const, project_id: pid, notebook_id: nid };

		if (body.access.mode === 'public') {
			await authorizePublish(c, pid, nid, 'enable public access for an app link');
			const binding = await deps.services.publicPublications.bindIntegrations(
				pid,
				nid,
				deps.services.deepLinks,
				publicationPolicy(deps),
			);
			if (!binding) {
				throw new ConflictError(
					'Publish the notebook for public links before making a link public',
				);
			}
			const { link, changed } = await deps.services.deepLinks.setAccess(
				slug,
				target,
				body.registration_id,
				{
					mode: 'public',
					approvedIntegrations: binding.approved.length > 0,
					expected_grant_id: body.expected_grant_id,
				},
				user.id,
			);
			await revokeIfLabeled(c, pid, nid, link, {
				revokeUnverified: body.expected_grant_id === null,
			});
			if (changed) {
				await deps.services.events
					.append({
						event: 'deep_link.public.enabled',
						actor: user.id,
						project_id: pid,
						notebook_id: nid,
						slug: link.slug,
						allow_project_integrations: binding.approved.length > 0,
					})
					.catch(() => {});
			}
			// An unchanged request still retires earlier leftovers, so repeating it retries teardown.
			if (!(await retirePublicApps(deps, pid, { nid, requestId: c.get('requestId') }))) {
				throw new TeardownIncompleteError(
					'The change is saved. Some running sessions are still stopping.',
				);
			}
			return c.json({ success: true as const, data: link }, 200);
		}

		// Disabling public access works even if the deployment gate was later turned off.
		const project = await assertProjectRole(
			deps.services.projects,
			pid,
			user,
			'deep-link.manage',
			deps,
		);
		await loadAuthorizedNotebookMeta(deps, project, nid, user, 'deep-link.manage');
		const { link, changed } = await deps.services.deepLinks.setAccess(
			slug,
			target,
			body.registration_id,
			{ mode: 'inherit', expected_grant_id: body.expected_grant_id },
			user.id,
		);
		if (changed) {
			await deps.services.events
				.append({
					event: 'deep_link.public.disabled',
					actor: user.id,
					project_id: pid,
					notebook_id: nid,
					slug: link.slug,
				})
				.catch(() => {});
		}
		if (!(await retirePublicApps(deps, pid, { nid, requestId: c.get('requestId') }))) {
			throw new TeardownIncompleteError(
				'Public access is off. Some running sessions are still stopping.',
			);
		}
		return c.json({ success: true as const, data: link }, 200);
	},
);
app.openapi(publishPreview, async (c) => {
	const deps = c.get('deps');
	const { pid, nid } = c.req.valid('param');
	await authorizePublish(c, pid, nid, 'review a public publication');
	const access = await readPublicAccess(deps, pid, nid);
	const preview = await deps.services.publicPublications.preview(pid, nid);
	return c.json(
		{
			success: true as const,
			data: {
				...preview,
				integrations_blocked: access?.blocked,
				integrations: await reviewIntegrations(deps, pid),
				publication: preview.publication && withoutSchemaVersion(preview.publication),
				limits: {
					max_files: PUBLIC_PUBLICATION_LIMITS.maxFiles,
					max_file_bytes: PUBLIC_PUBLICATION_LIMITS.maxFileBytes,
					max_total_bytes: PUBLIC_PUBLICATION_LIMITS.maxTotalBytes,
				},
			},
		},
		200,
	);
});
app.openapi(activePublication, async (c) => {
	const deps = c.get('deps');
	const { pid, nid } = c.req.valid('param');
	await authorizePublish(c, pid, nid, 'read a public publication');
	await readPublicAccess(deps, pid, nid);
	const publication = await deps.services.publicPublications.active(pid, nid, 'review');
	return c.json(
		{
			success: true as const,
			data: publication && {
				...withoutSchemaVersion(publication),
				version_saved_at: publicationVersionSavedAt(publication),
			},
		},
		200,
	);
});
app.openapi(publish, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { pid, nid } = c.req.valid('param');
	await authorizePublish(c, pid, nid, 'publish a notebook for public app links');
	const { publication, changed } = await deps.services.publicPublications.publish(
		pid,
		nid,
		c.req.valid('json'),
		user.id,
		() => reviewIntegrations(deps, pid),
	);
	if (changed) {
		await deps.services.events
			.append({
				event: 'deep_link.public.published',
				actor: user.id,
				project_id: pid,
				notebook_id: nid,
				publication_id: publication.publication_id,
				version_id: publication.version_id,
				file_count: publication.files.length,
			})
			.catch(() => {});
	}
	await deps.services.publicPublications.pruneSuperseded(pid, nid).catch((err: unknown) =>
		logEvent({
			level: 'warn',
			event: 'public_publication_prune_failed',
			project_id: pid,
			notebook_id: nid,
			request_id: c.get('requestId'),
			error: describeError(err),
		}),
	);
	const retired = await retirePublicApps(deps, pid, { nid, requestId: c.get('requestId') });
	await deps.services.deepLinks.syncPublicationHints(
		{ kind: 'app', project_id: pid, notebook_id: nid },
		deps.services.publicPublications,
	);
	if (!retired) {
		throw new TeardownIncompleteError(
			'The publication is active. Some running sessions are still stopping.',
		);
	}
	return c.json({ success: true as const, data: withoutSchemaVersion(publication) }, 200);
});
app.openapi(
	{ ...rename, path: `${notebookPath}/:slug{[\\s\\S]+}/rename`, hide: true },
	async (c) => {
		const deps = c.get('deps');
		const user = c.get('user');
		const { pid, nid, slug } = c.req.valid('param');
		const body = c.req.valid('json');
		const target = { kind: 'app' as const, project_id: pid, notebook_id: nid };
		const project = await assertProjectRole(
			deps.services.projects,
			pid,
			user,
			'deep-link.manage',
			deps,
		);
		await loadAuthorizedNotebookMeta(deps, project, nid, user, 'deep-link.manage');
		const existing = (await deps.services.deepLinks.list(target, 'reconcile')).find(
			(link) => link.slug === slug,
		);
		if (!existing) throw new NotFoundError('App link not found');
		const wasPublic = existing.access.mode === 'public';
		if (wasPublic) {
			await authorizePublish(c, pid, nid, 'rename a public app link');
			await readPublicAccess(deps, pid, nid);
		}
		// The service refuses a link that became public after this check.
		const link = await deps.services.deepLinks
			.rename(slug, body.new_slug, target, body.registration_id, {
				actor: user.id,
				allowPublic: wasPublic,
			})
			.catch(async (error: unknown) => {
				// Sandboxes must not outlive a grant the failed rename released, but a rename refused
				// before that must not interrupt visitors.
				const current = await deps.services.deepLinks.resolve(slug).catch(() => null);
				if (wasPublic && current?.registration_id !== existing.registration_id) {
					await retirePublicApps(deps, pid, { nid, requestId: c.get('requestId') }).catch(() => {});
				}
				throw error;
			});
		if (link.access.mode === 'public')
			await revokeIfLabeled(c, pid, nid, link, { revokeUnverified: link.slug !== slug });
		if (link.slug !== slug) {
			await deps.services.events
				.append({
					event: 'deep_link.renamed',
					actor: user.id,
					project_id: pid,
					notebook_id: nid,
					slug: link.slug,
					previous_slug: slug,
					public: link.access.mode === 'public',
				})
				.catch(() => {});
		}
		if (
			link.access.mode === 'public' &&
			!(await retirePublicApps(deps, pid, { nid, requestId: c.get('requestId') }))
		) {
			throw new TeardownIncompleteError(
				'The app link is renamed. Some running sessions are still stopping.',
			);
		}
		return c.json({ success: true as const, data: link }, 200);
	},
);
app.openapi({ ...release, path: `${notebookPath}/:slug{[\\s\\S]+}`, hide: true }, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { pid, nid, slug } = c.req.valid('param');
	const project = await assertProjectRole(
		deps.services.projects,
		pid,
		user,
		'deep-link.manage',
		deps,
	);
	await loadAuthorizedNotebookMeta(deps, project, nid, user, 'deep-link.manage');
	const retire = await deps.services.deepLinks.release(
		slug,
		{ kind: 'app', project_id: pid, notebook_id: nid },
		c.req.valid('query').registration_id,
	);
	if (retire && !(await retirePublicApps(deps, pid, { nid, requestId: c.get('requestId') }))) {
		throw new TeardownIncompleteError(
			'The app link is removed. Some running sessions are still stopping.',
		);
	}
	return c.json({ success: true as const, data: null }, 200);
});
export default app;
