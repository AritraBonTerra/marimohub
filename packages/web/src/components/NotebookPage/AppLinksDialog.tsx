import { Protect } from '@/components/ui/Protect';
import { useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Copy, Pencil, Trash2 } from 'lucide-react';
import { useDeepLinksQuery, useRegisterDeepLink, useReleaseDeepLink } from '@/api/deepLinks';
import {
	AccessBadge,
	AccessToggle,
	PublicLinksPanel,
	usePublicLinks,
} from './publicApps/PublicLinksPanel';
import { RenameLinkRow, useRenameLink, SLUG_HELP } from './publicApps/RenameLinkRow';
import { slugProblem } from './publicApps/slugProblem';
import { ChangeError } from './publicApps/ChangeError';
import { DeepLinkSlugSchema } from '@marimo-hub/core/deep-link-slug';
import { toast } from 'sonner';
import { Button } from '@/components/ui/Button';
import { DialogModal } from '@/components/ui/Dialog';
import { IconButton } from '@/components/ui/IconButton';
import { TextField } from '@/components/ui/TextField';
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard';
import { withBasePath } from '@/lib/basePath';
import { shareableNotebookQuery } from '@/lib/notebookUrls';

export interface AppLinksDialogProps {
	projectId: string;
	notebookId: string;
	canManage: boolean;
	search?: string;
	onClose: () => void;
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

	const access = usePublicLinks(projectId, notebookId, canManage, links);
	const { publicLinksAvailable, hasSecurityLabels, updateAccess } = access;
	const renameState = useRenameLink(projectId, notebookId, links);
	const { rename, setRenaming } = renameState;
	const { copy } = useCopyToClipboard();
	const list = useRef<HTMLUListElement>(null);
	const [slug, setSlug] = useState('');
	const canonicalSlug = slug.trim().toLowerCase();
	const valid = DeepLinkSlugSchema.safeParse(canonicalSlug).success;
	const resetChanges = () => {
		updateAccess.reset();
		release.reset();
		rename.reset();
	};
	const removeLink = (link: { slug: string; registration_id: string }, onSettled?: () => void) =>
		release.mutate(link, { onSuccess: () => toast.success('App link removed'), onSettled });
	const pending =
		register.isPending || release.isPending || rename.isPending || updateAccess.isPending;

	return (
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
				<ul
					ref={list}
					tabIndex={-1}
					aria-label="App links"
					className="flex flex-col gap-2 outline-none"
				>
					{currentLinks?.map((link) => (
						<li
							key={link.registration_id}
							className="flex flex-wrap items-center gap-2 rounded-md border p-2.5"
						>
							<div className="min-w-0 flex-1">
								<a
									href={pathFor(link.slug)}
									className="block wrap-anywhere text-sm text-primary underline"
								>
									{urlFor(link.slug)}
								</a>
								<AccessBadge link={link} state={access} />
							</div>
							<Protect can={canManage}>
								<AccessToggle
									link={link}
									state={access}
									pending={pending}
									resetChanges={resetChanges}
								/>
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
										pending ||
										(link.access?.mode === 'public' && (!publicLinksAvailable || hasSecurityLabels))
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
										if (link.access?.mode === 'public') access.setPendingRemoval(link);
										else removeLink(link);
									}}
								>
									<Trash2 className="size-4" />
								</IconButton>
							</Protect>
							<RenameLinkRow link={link} state={renameState} pending={pending} urlFor={urlFor} />
						</li>
					))}
				</ul>
				<PublicLinksPanel
					state={access}
					pending={pending}
					currentLinks={currentLinks}
					urlFor={urlFor}
					removing={release.isPending}
					onRemove={(link) =>
						removeLink(link, () => {
							// The confirm would hand focus back to the removed link's button.
							flushSync(() => access.setPendingRemoval(null));
							list.current?.focus();
						})
					}
				/>
				{release.isError && (
					<ChangeError error={release.error} onRetry={() => removeLink(release.variables)} />
				)}
				{renameState.error}
				<Protect can={canManage}>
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
							error={slugProblem(canonicalSlug)}
							maxLength={63}
							isDisabled={pending}
						/>
						<p className="text-xs text-muted-foreground">{SLUG_HELP}</p>
						{valid && (
							<p className="wrap-anywhere text-xs text-muted-foreground">{urlFor(canonicalSlug)}</p>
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
				</Protect>
			</div>
		</DialogModal>
	);
}
