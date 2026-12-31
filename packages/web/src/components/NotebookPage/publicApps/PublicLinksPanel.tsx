import { Protect } from '@/components/ui/Protect';
import { useState } from 'react';
import { Globe, Lock } from 'lucide-react';
import { usePublicationQuery, useUpdateDeepLinkAccess } from '@/api/deepLinks';
import type { useDeepLinksQuery } from '@/api/deepLinks';
import { PublishReviewDialog } from './PublishReviewDialog';
import { INTEGRATIONS_WARNING } from './IntegrationsReviewSection';
import { ChangeError } from './ChangeError';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { projectQueryOptions, useCapabilitiesQuery, useNotebookQuery } from '@/api/hooks';
import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { formatAbsolute } from '@/lib/time';

type PendingToggle = {
	kind: 'enable' | 'disable';
	slug: string;
	registration_id: string;
	grant: string | null;
};
type PendingRemoval = { slug: string; registration_id: string };
type Links = ReturnType<typeof useDeepLinksQuery>;
type Link = NonNullable<Links['data']>[number];
export function usePublicLinks(
	projectId: string,
	notebookId: string,
	canManage: boolean,
	links: Links,
) {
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
	const [pendingToggle, setPendingToggle] = useState<PendingToggle | null>(null);
	const [pendingRemoval, setPendingRemoval] = useState<PendingRemoval | null>(null);
	/** Open while reviewing; `enable` is the link to make public once published. */
	const [review, setReview] = useState<{ enable?: PendingToggle } | null>(null);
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
		updateAccess.mutate(
			{ ...request, expected_grant_id: current.access.grant_id ?? null },
			{
				onSuccess: () => toast.success('Running sessions stopped'),
			},
		);
	};

	return {
		projectId,
		notebookId,
		canManage,
		publicLinksAvailable,
		allowIntegrationsOptIn,
		hasSecurityLabels,
		publication,
		publicationEligible,
		publicationQuery,
		projectQuery,
		notebookQuery,
		managesPublicLinks,
		currentVersionId,
		updateAccess,
		pendingToggle,
		setPendingToggle,
		pendingRemoval,
		setPendingRemoval,
		review,
		setReview,
		retryAccessChange,
	};
}

type State = ReturnType<typeof usePublicLinks>;
export function AccessBadge({ link, state }: { link: Link; state: State }) {
	const { publication } = state;
	const isPublic = link.access?.mode === 'public';
	const usesProjectIntegrations = (publication?.approved_integrations?.length ?? 0) > 0;
	return (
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
	);
}

export function AccessToggle({
	link,
	state,
	pending,
	resetChanges,
}: {
	link: Link;
	state: State;
	pending: boolean;
	resetChanges: () => void;
}) {
	const { publicLinksAvailable, hasSecurityLabels, publication, setReview, setPendingToggle } =
		state;
	const isPublic = link.access?.mode === 'public';
	if (!publicLinksAvailable && !isPublic) return null;
	return (
		<Button
			variant="ghost"
			size="sm"
			// Making a link public depends on whether a publication exists.
			isDisabled={pending || (!isPublic && (hasSecurityLabels || publication === undefined))}
			onPress={() => {
				resetChanges();
				const toggle: PendingToggle = {
					kind: isPublic ? 'disable' : 'enable',
					grant: link.access?.grant_id ?? null,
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
	);
}

/** On its own line, so a long URL breaks at its separators before breaking inside a word. */
function LinkUrl({ url }: { url: string }) {
	return <strong className="mb-2 block text-foreground">{url}</strong>;
}

export function PublicLinksPanel({
	state,
	pending,
	currentLinks,
	urlFor,
	removing,
	onRemove,
}: {
	state: State;
	pending: boolean;
	currentLinks: Links['data'];
	urlFor: (slug: string) => string;
	removing: boolean;
	onRemove: (link: PendingRemoval, onSettled: () => void) => void;
}) {
	const {
		projectId,
		notebookId,
		canManage,
		publicLinksAvailable,
		allowIntegrationsOptIn,
		hasSecurityLabels,
		publication,
		publicationEligible,
		publicationQuery,
		projectQuery,
		notebookQuery,
		managesPublicLinks,
		currentVersionId,
		updateAccess,
		pendingToggle,
		setPendingToggle,
		pendingRemoval,
		setPendingRemoval,
		review,
		setReview,
		retryAccessChange,
	} = state;
	const anyPublic = currentLinks?.some((link) => link.access?.mode === 'public');
	return (
		<>
			{publication !== undefined && !hasSecurityLabels && (
				<div className="flex flex-col gap-2 rounded-md border p-2.5 text-sm">
					{publication ? (
						<>
							<p>
								{anyPublic === false
									? 'Published version saved'
									: 'Public links serve the version saved'}{' '}
								{formatAbsolute(publication.version_saved_at)}
								{publication.commit && <> at commit {publication.commit.slice(0, 7)}</>}, with{' '}
								{publication.files.length} {publication.files.length === 1 ? 'file' : 'files'}.
								{anyPublic === false && ' No link is public right now.'}
							</p>
							{/* Workspace files can change without a new notebook version, so review stays available. */}
							<div className="flex flex-wrap items-center gap-2">
								{currentVersionId && currentVersionId !== publication.version_id ? (
									<>
										<span className="text-muted-foreground">The notebook has a newer version.</span>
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
					) : anyPublic ? (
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
							Not published yet. Making a link public first asks you to review exactly which files
							visitors can run.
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
						{pendingToggle && <LinkUrl url={urlFor(pendingToggle.slug)} />}
						Anyone with this address will be able to open and interact with this app without signing
						in. Source code, edit mode, cloud WIF credentials, org integrations, and the rest of
						marimohub stay inaccessible. Visitors of this notebook’s other public links must reopen
						the app.
					</>
				}
				onConfirm={() => {
					if (pendingToggle?.kind !== 'enable') return;
					updateAccess.mutate(
						{
							slug: pendingToggle.slug,
							registration_id: pendingToggle.registration_id,
							expected_grant_id: null,
							access: { mode: 'public' },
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
				{!!publication?.approved_integrations?.length && (
					<Callout variant="warning">{INTEGRATIONS_WARNING}</Callout>
				)}
			</ConfirmDialog>
			{review && (
				<PublishReviewDialog
					projectId={projectId}
					notebookId={notebookId}
					disconnectsVisitors={Boolean(publication) && anyPublic !== false}
					integrationsOptIn={allowIntegrationsOptIn}
					onClose={() => setReview(null)}
					onPublished={() => {
						if (review?.enable) setPendingToggle(review.enable);
					}}
				/>
			)}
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
					if (pendingToggle?.kind !== 'disable') return;
					updateAccess.mutate(
						{
							slug: pendingToggle.slug,
							registration_id: pendingToggle.registration_id,
							expected_grant_id: pendingToggle.grant,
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
			<ConfirmDialog
				isOpen={pendingRemoval !== null}
				onClose={() => setPendingRemoval(null)}
				title="Remove public link?"
				confirmLabel="Remove link"
				pendingLabel="Removing…"
				isPending={removing}
				description={
					<>
						{pendingRemoval && <LinkUrl url={urlFor(pendingRemoval.slug)} />}
						This address stops working right away, and visitors of all this notebook’s public links
						are disconnected. The name becomes available to others, so the old address may later
						open a different app.
					</>
				}
				onConfirm={() => {
					if (pendingRemoval) onRemove(pendingRemoval, () => setPendingRemoval(null));
				}}
			/>
		</>
	);
}
