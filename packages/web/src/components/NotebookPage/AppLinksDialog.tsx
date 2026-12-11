import { Protect } from '@/components/ui/Protect';
import { useId, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { DeepLinkSlugSchema } from '@marimo-hub/core/deep-link-slug';
import { Copy, Globe, Lock, Pencil, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { ApiRequestError } from '@/api/client';
import {
	useDeepLinksQuery,
	fetchPublication,
	usePublicationQuery,
	usePublishNotebook,
	usePublishPreviewQuery,
	useRegisterDeepLink,
	useReleaseDeepLink,
	useRenameDeepLink,
	useUpdateDeepLinkAccess,
} from '@/api/deepLinks';
import {
	projectQueryOptions,
	useCapabilitiesQuery,
	useIntegrationsQuery,
	useNotebookQuery,
} from '@/api/hooks';
import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { DialogModal } from '@/components/ui/Dialog';
import { IconButton } from '@/components/ui/IconButton';
import { TextField } from '@/components/ui/TextField';
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard';
import { withBasePath } from '@/lib/basePath';
import { shareableNotebookQuery } from '@/lib/notebookUrls';
import { formatAbsolute } from '@/lib/time';
import { PublishFileTree } from './PublishFileTree';

interface AppLinksDialogProps {
	projectId: string;
	notebookId: string;
	canManage: boolean;
	search?: string;
	onClose: () => void;
}

/**
 * Retry is offered when a revocation or publication is saved but running sessions are still
 * stopping. Replaying either only finishes teardown: a revocation can only close access, and the
 * same publish request does not publish again. Earlier sessions of a newly public link stop on
 * their own.
 */
function ChangeError({ error, onRetry }: { error: Error; onRetry?: () => void }) {
	return (
		<div role="alert" className="text-sm text-destructive">
			{error.message}{' '}
			{onRetry && error instanceof ApiRequestError && error.code === 'TEARDOWN_INCOMPLETE' && (
				<Button variant="ghost" onPress={onRetry}>
					Try again
				</Button>
			)}
		</div>
	);
}

type PendingToggle =
	| { kind: 'enable'; slug: string; registration_id: string }
	| { kind: 'disable'; slug: string; registration_id: string };

const INTEGRATIONS_WARNING =
	'Visitors can make this notebook’s approved queries run with the project’s integration credentials.';

const SLUG_HELP =
	'Use letters, digits, and hyphens, with / between segments. Start and end each segment with a letter or digit. Maximum 63 characters. Names are shared across this hub.';

const shortCommit = (commit: string) => commit.slice(0, 7);

type ProjectIntegration = { id: string; name: string; kind: string };

/** The opt-in shared by making a link public and republishing. */
function IntegrationsOptIn({
	checked,
	onChange,
	integrations,
	disabled = false,
}: {
	checked: boolean;
	onChange: (checked: boolean) => void;
	integrations: readonly ProjectIntegration[];
	disabled?: boolean;
}) {
	const id = useId();
	return (
		<div className="flex flex-col gap-2 rounded-md border p-3 text-sm">
			<div className="flex items-start gap-2">
				<input
					id={id}
					aria-labelledby={`${id}-label`}
					type="checkbox"
					className="mt-1"
					checked={checked}
					disabled={disabled}
					onChange={(event) => onChange(event.target.checked)}
				/>
				<label id={`${id}-label`} htmlFor={id} className="cursor-pointer">
					<span className="font-medium text-foreground">Include this project’s integrations</span>
					<span className="mt-0.5 block text-xs text-muted-foreground">
						Allows the public app to use enabled project-scoped integrations (such as databases or
						custom environment variables). Use read-only credentials.
					</span>
				</label>
			</div>
			{checked && <Callout variant="warning">{INTEGRATIONS_WARNING}</Callout>}
			{integrations.length > 0 ? (
				<ul className="ml-6 list-disc text-xs text-muted-foreground">
					{integrations.map((entry) => (
						<li key={entry.id}>
							{entry.name} ({entry.kind})
						</li>
					))}
				</ul>
			) : (
				<p className="ml-6 text-xs text-muted-foreground">
					No enabled project-scoped integrations configured.
				</p>
			)}
		</div>
	);
}

/**
 * The owner confirms exactly which files public links serve. The entry notebook and
 * `pyproject.toml` are always included; other files start checked only when preselected.
 * With `integrationsOptIn`, the owner also chooses whether the notebook's public links use
 * project integrations; `onPublished` receives that choice.
 */
function PublishReviewDialog({
	projectId,
	notebookId,
	isOpen,
	republishing,
	usesProjectIntegrations,
	integrationsOptIn,
	onClose,
	onPublished,
	beforePublish,
}: {
	projectId: string;
	notebookId: string;
	isOpen: boolean;
	republishing: boolean;
	usesProjectIntegrations: boolean;
	integrationsOptIn?: { initial: boolean; integrations: readonly ProjectIntegration[] };
	onClose: () => void;
	onPublished: (includeProjectIntegrations?: boolean) => void;
	/** Runs before the publication goes live; publishing stops if it returns false. */
	beforePublish?: (includeProjectIntegrations: boolean) => Promise<boolean>;
}) {
	const preview = usePublishPreviewQuery(projectId, notebookId, isOpen);
	const publish = usePublishNotebook(projectId, notebookId);
	// Pre-publication updates count as publishing, so the review stays locked through them.
	const [preparing, setPreparing] = useState(false);
	const publishing = preparing || publish.isPending;
	const [selection, setSelection] = useState<{ version_id: string; paths: Set<string> } | null>(
		null,
	);
	const [includeIntegrations, setIncludeIntegrations] = useState<boolean | null>(null);
	const includeProjectIntegrations = integrationsOptIn
		? (includeIntegrations ?? integrationsOptIn.initial)
		: undefined;
	const review = preview.isFetching ? undefined : preview.data;
	const filePaths = useMemo(() => review?.files.map((file) => file.path) ?? [], [review]);
	const published = new Set(review?.publication?.files.map((file) => file.path));
	const chosen =
		review && selection?.version_id === review.version_id
			? selection.paths
			: new Set(
					review?.files.flatMap((file) =>
						// Republishing starts from what the active publication already serves.
						file.preselected || published.has(file.path) ? [file.path] : [],
					),
				);
	const drifted = publish.error instanceof ApiRequestError && publish.error.status === 409;
	const close = () => {
		setSelection(null);
		setIncludeIntegrations(null);
		publish.reset();
		onClose();
	};
	const reload = () => {
		setSelection(null);
		publish.reset();
		void preview.refetch();
	};
	const toggle = (toggled: readonly string[], checked: boolean) => {
		if (!review) return;
		const paths = new Set(chosen);
		for (const path of toggled) {
			if (checked) paths.add(path);
			else paths.delete(path);
		}
		setSelection({ version_id: review.version_id, paths });
	};
	const submit = async (body: Parameters<typeof publish.mutate>[0]) => {
		// Integrations come off before the new version goes live, so no visitor ever gets the new
		// version with credentials the owner just excluded.
		if (publishing) return;
		if (includeProjectIntegrations === false && beforePublish) {
			setPreparing(true);
			const ready = await beforePublish(false).finally(() => setPreparing(false));
			if (!ready) return;
		}
		publish.mutate(body, {
			onSuccess: () => {
				toast.success('Published for public links');
				close();
				onPublished(includeProjectIntegrations);
			},
		});
	};

	const retryPublish = async () => {
		const request = publish.variables;
		if (!request) return;
		// Another manager may have published since; replaying this request would replace theirs.
		const lookup = await fetchPublication(projectId, notebookId).then(
			(publication) => ({ publication }),
			() => null,
		);
		if (!lookup) return;
		const active = lookup.publication;
		const extras =
			active?.files.filter(
				(file) => file.path !== active.entry_notebook && file.path !== 'pyproject.toml',
			) ?? [];
		const stillActive =
			active?.version_id === request.version_id &&
			extras.length === request.files.length &&
			request.files.every((file) =>
				extras.some((extra) => extra.path === file.path && extra.sha256 === file.sha256),
			);
		if (!stillActive) {
			toast('A newer publication is already active.');
			close();
			return;
		}
		void submit(request);
	};

	return (
		<ConfirmDialog
			isOpen={isOpen}
			onClose={close}
			title="Review public publication"
			variant="primary"
			confirmLabel="Publish"
			pendingLabel="Publishing…"
			isPending={publishing}
			confirmDisabled={!review || drifted}
			description="Public links serve only this version and the files below. Nothing else in the workspace reaches visitors."
			onConfirm={() => {
				if (!review) return;
				void submit({
					version_id: review.version_id,
					files: review.files.flatMap(({ path, sha256 }) =>
						chosen.has(path) ? [{ path, sha256 }] : [],
					),
				});
			}}
		>
			{preview.isError && (
				<div role="alert" className="text-sm text-destructive">
					{preview.error.message}{' '}
					<Button variant="ghost" onPress={reload}>
						Try again
					</Button>
				</div>
			)}
			{!review && !preview.isError && <output className="text-sm">Loading files…</output>}
			{review && (
				<div className="flex flex-col gap-3 text-sm">
					<p className="text-muted-foreground">
						Version saved {formatAbsolute(review.saved_at)}
						{review.commit && <> at commit {shortCommit(review.commit)}</>}
					</p>
					<div>
						<p className="font-medium">Always included</p>
						<ul className="mt-1 ml-5 list-disc text-muted-foreground">
							<li>{review.entry_notebook.path}</li>
							{review.pyproject && <li>{review.pyproject.path}</li>}
						</ul>
					</div>
					<fieldset>
						<legend className="font-medium">Workspace files</legend>
						{review.files.length > 0 && (
							<div className="mt-1 flex items-center gap-2">
								<span className="text-muted-foreground">
									{chosen.size} of {review.files.length} selected
								</span>
								<Button
									variant="ghost"
									size="sm"
									isDisabled={chosen.size === review.files.length}
									onPress={() =>
										setSelection({
											version_id: review.version_id,
											paths: new Set(review.files.map((file) => file.path)),
										})
									}
								>
									Select all
								</Button>
								<Button
									variant="ghost"
									size="sm"
									isDisabled={chosen.size === 0}
									onPress={() => setSelection({ version_id: review.version_id, paths: new Set() })}
								>
									Clear
								</Button>
							</div>
						)}
						{review.files.length === 0 ? (
							<p className="mt-1 text-muted-foreground">No other workspace files.</p>
						) : (
							<PublishFileTree
								key={review.version_id}
								paths={filePaths}
								chosen={chosen}
								onToggle={toggle}
							/>
						)}
						<p className="mt-1 text-xs text-muted-foreground">
							Modules the notebook imports start checked. Check data files the app reads. Hidden
							files such as .env and .git are never published.
						</p>
					</fieldset>
					{integrationsOptIn ? (
						<IntegrationsOptIn
							checked={includeProjectIntegrations === true}
							onChange={setIncludeIntegrations}
							integrations={integrationsOptIn.integrations}
							disabled={publishing}
						/>
					) : (
						usesProjectIntegrations && <Callout variant="warning">{INTEGRATIONS_WARNING}</Callout>
					)}
					{republishing && (
						<Callout variant="info">
							Publishing disconnects current visitors of this notebook’s public links; they reopen
							the app to get the new version. A sandbox URL a visitor copied keeps working until its
							sandbox stops.
						</Callout>
					)}
				</div>
			)}
			{publish.isError &&
				(drifted ? (
					<div role="alert" className="text-sm text-destructive">
						{publish.error.message}{' '}
						<Button variant="ghost" onPress={reload}>
							Reload review
						</Button>
					</div>
				) : (
					<ChangeError error={publish.error} onRetry={() => void retryPublish()} />
				))}
		</ConfirmDialog>
	);
}

export function AppLinksDialog({
	projectId,
	notebookId,
	canManage,
	search = '',
	onClose,
}: AppLinksDialogProps) {
	const query = shareableNotebookQuery(search).toString();
	const pathFor = (slug: string) => withBasePath(`/app/${slug}${query ? `?${query}` : ''}`);
	const urlFor = (slug: string) => new URL(pathFor(slug), window.location.origin).toString();
	const links = useDeepLinksQuery(projectId, notebookId);
	const currentLinks = links.isFetchedAfterMount && !links.isError ? links.data : undefined;
	const register = useRegisterDeepLink(projectId, notebookId);
	const release = useReleaseDeepLink(projectId, notebookId);
	const rename = useRenameDeepLink(projectId, notebookId);
	const updateAccess = useUpdateDeepLinkAccess(projectId, notebookId);
	const { data: capabilities } = useCapabilitiesQuery();
	const publicLinksAvailable = Boolean(capabilities?.public_app_links?.available);
	const allowIntegrationsOptIn = Boolean(
		capabilities?.public_app_links?.allow_project_integrations,
	);
	const projectQuery = useQuery({
		...projectQueryOptions(projectId),
		enabled: canManage && publicLinksAvailable,
	});
	const notebookQuery = useNotebookQuery(projectId, notebookId, {
		enabled: canManage && publicLinksAvailable,
	});
	const hasSecurityLabels = Boolean(
		projectQuery.data?.security_labels || notebookQuery.data?.meta.security_labels,
	);
	const managesPublicLinks = canManage && publicLinksAvailable;
	// Labeled notebooks can never be published, so their publication is not looked up.
	const publicationEligible =
		managesPublicLinks && projectQuery.isSuccess && notebookQuery.isSuccess && !hasSecurityLabels;
	const publicationQuery = usePublicationQuery(projectId, notebookId, publicationEligible);
	const publication = publicationQuery.isSuccess ? publicationQuery.data : undefined;
	const currentVersionId = notebookQuery.data?.source.current_version_id;
	const integrationsQuery = useIntegrationsQuery(
		{ pid: projectId },
		canManage && publicLinksAvailable && allowIntegrationsOptIn,
	);
	const projectIntegrations = (integrationsQuery.data ?? []).filter(
		(entry) => entry.scope === 'project' && entry.enabled,
	);

	const { copy } = useCopyToClipboard();
	const [slug, setSlug] = useState('');
	const [pendingToggle, setPendingToggle] = useState<PendingToggle | null>(null);
	const [includeProjectIntegrations, setIncludeProjectIntegrations] = useState(false);
	/** Open while reviewing; `enable` is the link to make public once published. */
	const [review, setReview] = useState<{ enable?: PendingToggle } | null>(null);
	const [renaming, setRenaming] = useState<{ registration_id: string; value: string } | null>(null);
	const canonicalSlug = slug.trim().toLowerCase();
	const valid = DeepLinkSlugSchema.safeParse(canonicalSlug).success;
	const renamedSlug = renaming?.value.trim().toLowerCase() ?? '';
	const renameValid = DeepLinkSlugSchema.safeParse(renamedSlug).success;
	const publicLinks = currentLinks?.filter((link) => link.access?.mode === 'public') ?? [];
	const resetChanges = () => {
		updateAccess.reset();
		release.reset();
		rename.reset();
	};
	const renameTeardownIncomplete =
		rename.error instanceof ApiRequestError && rename.error.code === 'TEARDOWN_INCOMPLETE';
	const submitRename = (link: { slug: string; registration_id: string }) => {
		if (!renameValid || pending) return;
		rename.mutate(
			{ slug: link.slug, registration_id: link.registration_id, new_slug: renamedSlug },
			{
				onSuccess: () => {
					setRenaming(null);
					toast.success('App link renamed');
				},
				onError: (error) => {
					// The rename is saved; only the teardown is left, so its retry moves below the list.
					if (error instanceof ApiRequestError && error.code === 'TEARDOWN_INCOMPLETE')
						setRenaming(null);
				},
			},
		);
	};
	const retryRename = async () => {
		const request = rename.variables;
		if (!request) return;
		const refreshed = await links.refetch();
		if (refreshed.isError) return;
		const current = refreshed.data?.find((link) => link.slug === request.new_slug);
		if (!current) {
			rename.reset();
			return;
		}
		// Renaming a link to its own slug only finishes the teardown.
		rename.mutate(
			{ slug: current.slug, registration_id: current.registration_id, new_slug: current.slug },
			{ onSuccess: () => toast.success('Running sessions stopped') },
		);
	};
	/** Brings every public link's integrations opt-in in line with the republish review. */
	const applyIntegrationsChoice = async (include: boolean) => {
		let changed = false;
		let stopping = false;
		const failed: string[] = [];
		// Reload first: a link another manager made private since must not be made public again.
		const refreshed = await links.refetch();
		if (refreshed.isError || !refreshed.data) {
			toast.error('The links could not be reloaded, so integrations were not updated.');
			return false;
		}
		const stillPublic = refreshed.data.filter((link) => link.access?.mode === 'public');
		// Every link is attempted: stopping early would leave later links on the old choice.
		for (const link of stillPublic) {
			if (Boolean(link.access?.allow_project_integrations) === include) continue;
			try {
				await updateAccess.mutateAsync({
					slug: link.slug,
					registration_id: link.registration_id,
					access: { mode: 'public', allow_project_integrations: include },
				});
				changed = true;
			} catch (error) {
				// The change is saved; the hub keeps stopping the old sessions.
				if (error instanceof ApiRequestError && error.code === 'TEARDOWN_INCOMPLETE') {
					changed = true;
					stopping = true;
				} else failed.push(link.slug);
			}
		}
		if (failed.length > 0) {
			toast.error(
				`Integrations were not updated for ${failed.join(', ')}. Review and republish again.`,
			);
			return false;
		}
		updateAccess.reset();
		if (changed)
			toast.success(
				`${include ? 'Public links use project integrations' : 'Project integrations removed'}${
					stopping ? '. Some running sessions are still stopping.' : ''
				}`,
			);
		return true;
	};
	const removeLink = (link: { slug: string; registration_id: string }) =>
		release.mutate(link, { onSuccess: () => toast.success('App link removed') });
	const retryAccessChange = async () => {
		const request = updateAccess.variables;
		if (!request) return;
		// Another manager may have made the link public again since; retrying must not undo that.
		const refreshed = await links.refetch();
		if (refreshed.isError) return;
		const current = refreshed.data?.find((link) => link.slug === request.slug);
		if (
			current?.registration_id !== request.registration_id ||
			current.access.mode !== request.access.mode
		) {
			updateAccess.reset();
			return;
		}
		updateAccess.mutate(request, {
			onSuccess: () => toast.success('Running sessions stopped'),
		});
	};
	const pending =
		register.isPending || release.isPending || rename.isPending || updateAccess.isPending;

	return (
		<>
			<DialogModal isOpen onClose={onClose} title="App links" width="lg">
				<div className="flex flex-col gap-4">
					<p className="text-sm text-muted-foreground">
						{publicLinksAvailable
							? 'App links use the notebook’s existing permissions by default. Managers can optionally make individual links publicly accessible without sign-in.'
							: 'App links use the notebook’s existing permissions. People must sign in and have permission to run the app.'}
					</p>
					{!links.isError && !links.isFetchedAfterMount && (
						<output className="text-sm">Loading links…</output>
					)}
					{links.isError && (
						<div role="alert" className="text-sm text-destructive">
							{links.error.message}{' '}
							<Button variant="ghost" onPress={() => void links.refetch()}>
								Try again
							</Button>
						</div>
					)}
					{currentLinks?.length === 0 && (
						<p className="text-sm text-muted-foreground">No app links yet.</p>
					)}
					<ul className="flex flex-col gap-2">
						{currentLinks?.map((link) => {
							const isPublic = link.access?.mode === 'public';
							const usesProjectIntegrations = Boolean(link.access?.allow_project_integrations);
							return (
								<li
									key={link.registration_id}
									className="flex flex-col gap-2 rounded-md border p-2.5"
								>
									<div className="flex items-center gap-2">
										<div className="min-w-0 flex-1">
											<a
												href={pathFor(link.slug)}
												className="block break-all text-sm text-primary underline"
											>
												{urlFor(link.slug)}
											</a>
											<div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
												<span
													className={
														isPublic
															? 'inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 font-medium text-emerald-700 dark:text-emerald-300'
															: 'inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 font-medium text-muted-foreground'
													}
												>
													{isPublic ? (
														<>
															<Globe className="size-3" /> Public
														</>
													) : (
														<>
															<Lock className="size-3" /> Private
														</>
													)}
												</span>
												{isPublic && usesProjectIntegrations && (
													<span className="inline-flex items-center rounded-full bg-amber-500/15 px-2 py-0.5 font-medium text-amber-700 dark:text-amber-300">
														Project integrations
													</span>
												)}
											</div>
										</div>
										<Protect can={canManage}>
											{(publicLinksAvailable || isPublic) && (
												<Button
													variant="ghost"
													size="sm"
													// Making a link public depends on whether a publication exists.
													isDisabled={
														pending ||
														(!isPublic && (hasSecurityLabels || publication === undefined))
													}
													onPress={() => {
														resetChanges();
														setIncludeProjectIntegrations(false);
														const toggle: PendingToggle = {
															kind: isPublic ? 'disable' : 'enable',
															slug: link.slug,
															registration_id: link.registration_id,
														};
														// The first public link needs a publication to serve.
														if (!isPublic && publication === null) setReview({ enable: toggle });
														else setPendingToggle(toggle);
													}}
												>
													{isPublic ? 'Make private' : 'Make public'}
												</Button>
											)}
										</Protect>
										<IconButton
											label={`Copy ${link.slug}`}
											onPress={() =>
												void copy(urlFor(link.slug)).then(
													(copied) => copied && toast.success('App link copied'),
												)
											}
										>
											<Copy className="size-4" />
										</IconButton>
										<Protect can={canManage}>
											<IconButton
												label={`Rename ${link.slug}`}
												// Renaming a public link issues a new public grant.
												isDisabled={
													pending || (isPublic && (!publicLinksAvailable || hasSecurityLabels))
												}
												onPress={() => {
													resetChanges();
													setRenaming({ registration_id: link.registration_id, value: link.slug });
												}}
											>
												<Pencil className="size-4" />
											</IconButton>
										</Protect>
										<Protect can={canManage}>
											<IconButton
												label={`Remove ${link.slug}`}
												isDisabled={pending}
												onPress={() => {
													resetChanges();
													removeLink(link);
												}}
											>
												<Trash2 className="size-4" />
											</IconButton>
										</Protect>
									</div>
									{renaming?.registration_id === link.registration_id && (
										<form
											className="flex flex-col gap-2 border-t pt-2"
											onSubmit={(event) => {
												event.preventDefault();
												submitRename(link);
											}}
										>
											<TextField
												label={`New slug for ${link.slug}`}
												value={renaming.value}
												onChange={(value) => {
													setRenaming({ registration_id: link.registration_id, value });
													rename.reset();
												}}
												maxLength={63}
												autoFocus
												isDisabled={rename.isPending}
											/>
											<p className="text-xs text-muted-foreground">{SLUG_HELP}</p>
											{renameValid && (
												<p className="break-all text-xs text-muted-foreground">
													{urlFor(renamedSlug)}
												</p>
											)}
											<p className="text-xs text-muted-foreground">
												The link keeps its access. Old URLs stop working, and the old name becomes
												available to others.
												{isPublic &&
													' Visitors of this notebook’s public links must reopen the app.'}
											</p>
											{rename.isError && !renameTeardownIncomplete && (
												<p role="alert" className="text-sm text-destructive">
													{rename.error.message}
												</p>
											)}
											<div className="flex gap-2">
												<Button
													type="submit"
													size="sm"
													isDisabled={!renameValid || renamedSlug === link.slug || pending}
												>
													{rename.isPending ? 'Renaming…' : 'Rename'}
												</Button>
												<Button
													variant="ghost"
													size="sm"
													isDisabled={rename.isPending}
													onPress={() => {
														setRenaming(null);
														rename.reset();
													}}
												>
													Cancel
												</Button>
											</div>
										</form>
									)}
								</li>
							);
						})}
					</ul>
					{publication !== undefined && !hasSecurityLabels && (
						<div className="flex flex-col gap-2 rounded-md border p-2.5 text-sm">
							{publication ? (
								<>
									<p>
										Public links serve the version saved{' '}
										{formatAbsolute(publication.version_saved_at)}
										{publication.commit && <> at commit {shortCommit(publication.commit)}</>}, with{' '}
										{publication.files.length} {publication.files.length === 1 ? 'file' : 'files'}.
									</p>
									{/* Workspace files can change without a new notebook version, so review stays available. */}
									<div className="flex flex-wrap items-center gap-2">
										{currentVersionId && currentVersionId !== publication.version_id ? (
											<>
												<span className="text-muted-foreground">
													The notebook has a newer version.
												</span>
												<Button
													variant="default"
													size="sm"
													isDisabled={pending}
													onPress={() => setReview({})}
												>
													Publish latest
												</Button>
											</>
										) : (
											<Button
												variant="ghost"
												size="sm"
												isDisabled={pending}
												onPress={() => setReview({})}
											>
												Review and republish
											</Button>
										)}
									</div>
								</>
							) : currentLinks?.some((link) => link.access?.mode === 'public') ? (
								<div className="flex flex-wrap items-center gap-2">
									<span className="text-muted-foreground">
										Public links stay unavailable until you publish a reviewed version.
									</span>
									<Button
										variant="default"
										size="sm"
										isDisabled={pending}
										onPress={() => setReview({})}
									>
										Publish
									</Button>
								</div>
							) : (
								<p className="text-muted-foreground">
									Not published yet. Making a link public first asks you to review exactly which
									files visitors can run.
								</p>
							)}
						</div>
					)}
					{managesPublicLinks && (projectQuery.isError || notebookQuery.isError) && (
						<p role="alert" className="text-sm text-destructive">
							Public access settings could not be loaded.{' '}
							<Button
								variant="ghost"
								onPress={() => {
									if (projectQuery.isError) void projectQuery.refetch();
									if (notebookQuery.isError) void notebookQuery.refetch();
								}}
							>
								Reload settings
							</Button>
						</p>
					)}
					{publicationEligible && publicationQuery.isError && (
						<p role="alert" className="text-sm text-destructive">
							The publication could not be loaded.{' '}
							<Button variant="ghost" onPress={() => void publicationQuery.refetch()}>
								Reload publication
							</Button>
						</p>
					)}
					<Protect can={canManage}>
						{publicLinksAvailable && hasSecurityLabels && (
							<p className="text-xs text-muted-foreground">
								Public access is unavailable while this project or notebook has security labels.
							</p>
						)}
					</Protect>
					{updateAccess.isError && (
						<ChangeError
							error={updateAccess.error}
							onRetry={
								updateAccess.variables.access.mode === 'inherit'
									? () => void retryAccessChange()
									: undefined
							}
						/>
					)}
					{release.isError && (
						<ChangeError error={release.error} onRetry={() => removeLink(release.variables)} />
					)}
					{rename.isError && renameTeardownIncomplete && (
						<ChangeError error={rename.error} onRetry={() => void retryRename()} />
					)}
					<Protect can={canManage}>
						<>
							<p className="text-xs text-muted-foreground">
								Removing a link makes its name available immediately. Old shared URLs may then open
								another app. Authenticated sessions and notebook permissions are unaffected.
							</p>
							<form
								className="flex flex-col gap-3 border-t pt-4"
								onSubmit={(event) => {
									event.preventDefault();
									if (!valid || pending) return;
									register.mutate(canonicalSlug, {
										onSuccess: () => {
											setSlug('');
											toast.success('App link created');
										},
									});
								}}
							>
								<TextField
									label="App slug"
									value={slug}
									onChange={(value) => {
										setSlug(value);
										register.reset();
									}}
									placeholder="team/overview"
									maxLength={63}
									isDisabled={pending}
								/>
								<p className="text-xs text-muted-foreground">{SLUG_HELP}</p>
								{valid && (
									<p className="break-all text-xs text-muted-foreground">{urlFor(canonicalSlug)}</p>
								)}
								{register.isError && (
									<p role="alert" className="text-sm text-destructive">
										{register.error.message}
									</p>
								)}
								<Button type="submit" isDisabled={!valid || pending}>
									{register.isPending ? 'Creating…' : 'Create app link'}
								</Button>
							</form>
						</>
					</Protect>
				</div>
			</DialogModal>

			<ConfirmDialog
				isOpen={pendingToggle?.kind === 'enable'}
				onClose={() => setPendingToggle(null)}
				title="Make app link public?"
				variant="primary"
				confirmLabel="Make public"
				pendingLabel="Publishing…"
				isPending={updateAccess.isPending}
				description={
					<>
						Anyone with <strong>{pendingToggle ? urlFor(pendingToggle.slug) : ''}</strong> will be
						able to open and interact with this app without signing in. Source code, edit mode,
						cloud WIF credentials, org integrations, and the rest of marimohub stay inaccessible.
						Visitors of this notebook’s other public links must reopen the app.
					</>
				}
				onConfirm={() => {
					if (!pendingToggle || pendingToggle.kind !== 'enable') return;
					updateAccess.mutate(
						{
							slug: pendingToggle.slug,
							registration_id: pendingToggle.registration_id,
							access: {
								mode: 'public',
								...(allowIntegrationsOptIn && includeProjectIntegrations
									? { allow_project_integrations: true }
									: {}),
							},
						},
						{
							onSuccess: () => {
								setPendingToggle(null);
								toast.success('App link is now public');
							},
							onError: () => {
								setPendingToggle(null);
							},
						},
					);
				}}
			>
				{allowIntegrationsOptIn && (
					<IntegrationsOptIn
						checked={includeProjectIntegrations}
						onChange={setIncludeProjectIntegrations}
						integrations={projectIntegrations}
					/>
				)}
			</ConfirmDialog>

			<PublishReviewDialog
				projectId={projectId}
				notebookId={notebookId}
				isOpen={review !== null}
				republishing={Boolean(publication)}
				usesProjectIntegrations={publicLinks.some(
					(link) => link.access?.allow_project_integrations,
				)}
				integrationsOptIn={
					allowIntegrationsOptIn && publicLinks.length > 0
						? {
								initial: publicLinks.every((link) => link.access?.allow_project_integrations),
								integrations: projectIntegrations,
							}
						: undefined
				}
				onClose={() => setReview(null)}
				beforePublish={applyIntegrationsChoice}
				onPublished={(includeProjectIntegrations) => {
					if (review?.enable) setPendingToggle(review.enable);
					// Removal already ran before publishing; adding waits until the new version is live.
					else if (includeProjectIntegrations === true)
						void applyIntegrationsChoice(true).catch(() => {});
				}}
			/>

			<ConfirmDialog
				isOpen={pendingToggle?.kind === 'disable'}
				onClose={() => setPendingToggle(null)}
				title="Turn off public access?"
				variant="danger"
				confirmLabel="Make private"
				pendingLabel="Revoking…"
				isPending={updateAccess.isPending}
				description="Visitors of all this notebook’s public links are disconnected and its public sandboxes are stopped. Other public links can be reopened. Signed-in members are unaffected."
				onConfirm={() => {
					if (!pendingToggle || pendingToggle.kind !== 'disable') return;
					updateAccess.mutate(
						{
							slug: pendingToggle.slug,
							registration_id: pendingToggle.registration_id,
							access: { mode: 'inherit' },
						},
						{
							onSuccess: () => {
								setPendingToggle(null);
								toast.success('Public access disabled');
							},
							onError: () => {
								setPendingToggle(null);
							},
						},
					);
				}}
			/>
		</>
	);
}
