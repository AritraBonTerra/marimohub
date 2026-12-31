import { useState } from 'react';
import { useRenameDeepLink } from '@/api/deepLinks';
import type { useDeepLinksQuery } from '@/api/deepLinks';
import { ChangeError } from './ChangeError';
import { slugProblem } from './slugProblem';
import { DeepLinkSlugSchema } from '@marimo-hub/core/deep-link-slug';
import { toast } from 'sonner';
import { ApiRequestError } from '@/api/client';
import { Button } from '@/components/ui/Button';
import { TextField } from '@/components/ui/TextField';

export const SLUG_HELP =
	'Use letters, digits, and hyphens, with / between segments. Start and end each segment with a letter or digit. Maximum 63 characters. Names are shared across this hub.';

export function useRenameLink(
	projectId: string,
	notebookId: string,
	links: ReturnType<typeof useDeepLinksQuery>,
) {
	const rename = useRenameDeepLink(projectId, notebookId);
	const [renaming, setRenaming] = useState<{ registration_id: string; value: string } | null>(null);
	const renamedSlug = renaming?.value.trim().toLowerCase() ?? '';
	const renameValid = DeepLinkSlugSchema.safeParse(renamedSlug).success;
	const renameTeardownIncomplete =
		rename.error instanceof ApiRequestError && rename.error.code === 'TEARDOWN_INCOMPLETE';
	const submitRename = (link: { slug: string; registration_id: string }) => {
		if (!renameValid || rename.isPending) return;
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
	return {
		rename,
		renaming,
		setRenaming,
		renamedSlug,
		renameValid,
		submitRename,
		renameTeardownIncomplete,
		error:
			rename.isError && renameTeardownIncomplete ? (
				<ChangeError error={rename.error} onRetry={() => void retryRename()} />
			) : null,
	};
}

export function RenameLinkRow({
	state,
	link,
	pending,
	urlFor,
}: {
	state: ReturnType<typeof useRenameLink>;
	link: NonNullable<ReturnType<typeof useDeepLinksQuery>['data']>[number];
	pending: boolean;
	urlFor: (slug: string) => string;
}) {
	const {
		rename,
		renaming,
		setRenaming,
		renamedSlug,
		renameValid,
		submitRename,
		renameTeardownIncomplete,
	} = state;
	if (renaming?.registration_id !== link.registration_id) return null;
	const isPublic = link.access?.mode === 'public';
	return (
		<form
			className="flex basis-full flex-col gap-2 border-t pt-2"
			onSubmit={(event) => {
				event.preventDefault();
				if (!pending) submitRename(link);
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
				error={slugProblem(renamedSlug)}
				autoFocus
				isDisabled={rename.isPending}
			/>
			<p className="text-xs text-muted-foreground">{SLUG_HELP}</p>
			{renameValid && (
				<p className="wrap-anywhere text-xs text-muted-foreground">{urlFor(renamedSlug)}</p>
			)}
			<p className="text-xs text-muted-foreground">
				The link keeps its access. Old URLs stop working, and the old name becomes available to
				others.
				{isPublic && ' Visitors of this notebook’s public links must reopen the app.'}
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
	);
}
