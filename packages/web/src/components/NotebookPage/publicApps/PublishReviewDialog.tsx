import { useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { ApiRequestError } from '@/api/client';
import { fetchPublication, usePublishNotebook, usePublishPreviewQuery } from '@/api/deepLinks';
import { ChangeError } from './ChangeError';
import { IntegrationsReviewSection, ReviewStatus } from './IntegrationsReviewSection';
import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { formatAbsolute } from '@/lib/time';
import { PublishFileTree } from '../PublishFileTree';

interface ReviewProps {
	projectId: string;
	notebookId: string;
	republishing: boolean;
	integrationsOptIn: boolean;
	onClose: () => void;
	onPublished: () => void;
}

function selectedRevisions(
	integrations: readonly { id: string; revision: string }[],
	include: (id: string, revision: string) => boolean,
) {
	const result = new Map<string, string>();
	for (const { id, revision } of integrations) {
		if (include(id, revision)) result.set(id, revision);
	}
	return result;
}

export function PublishReviewDialog({
	projectId,
	notebookId,
	republishing,
	integrationsOptIn,
	onClose,
	onPublished,
}: ReviewProps) {
	const preview = usePublishPreviewQuery(projectId, notebookId);
	const review =
		preview.isSuccess && preview.isFetchedAfterMount && !preview.isFetching
			? preview.data
			: undefined;
	const publish = usePublishNotebook(projectId, notebookId);
	const publishing = publish.isPending;
	const [selection, setSelection] = useState<Set<string> | null>(null);
	const [revisions, setRevisions] = useState<Map<string, string> | null>(null);
	const identity = review && `${review.version_id}:${review.publication?.publication_id}`;
	const [selectionIdentity, setSelectionIdentity] = useState(identity);
	const filePaths = useMemo(() => review?.files.map((file) => file.path) ?? [], [review]);
	if (identity && identity !== selectionIdentity) {
		setSelectionIdentity(identity);
		setSelection(null);
		setRevisions(null);
	} else if (review) {
		if (selection) {
			const kept = new Set(filePaths.filter((path) => selection.has(path)));
			if (kept.size !== selection.size) setSelection(kept);
		}
		if (revisions) {
			const kept = selectedRevisions(
				review.integrations,
				(id, revision) => revisions.get(id) === revision,
			);
			if (kept.size !== revisions.size) setRevisions(kept);
		}
	}
	const approved = review?.publication?.approved_integrations ?? [];
	const selected = new Set(revisions?.keys() ?? approved.map((entry) => entry.id));
	const chosenIntegrations = review?.integrations.filter((entry) => selected.has(entry.id)) ?? [];
	const gateClosed = !integrationsOptIn && approved.length > 0;
	const published = new Set(review?.publication?.files.map((file) => file.path));
	const chosen =
		selection ??
		new Set(
			review?.files.flatMap((file) =>
				// Republishing starts from what the active publication already serves.
				file.preselected || published.has(file.path) ? [file.path] : [],
			),
		);
	const conflict =
		publish.error instanceof ApiRequestError && publish.error.status === 409 ? publish.error : null;

	const description = useRef<HTMLSpanElement>(null);
	const reload = () => {
		description.current?.focus();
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
		setSelection(paths);
	};
	const submit = (body: Parameters<typeof publish.mutate>[0]) => {
		if (publishing || !review) return;
		publish.mutate(body, {
			onSuccess: () => {
				toast.success('Published for public links');
				onClose();
				onPublished();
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
			onClose();
			return;
		}
		submit(request);
	};

	return (
		<ConfirmDialog
			isOpen
			onClose={onClose}
			title="Review public publication"
			variant="primary"
			confirmLabel="Publish"
			pendingLabel="Publishing…"
			isPending={publishing}
			confirmDisabled={!review || !!conflict || (gateClosed && selected.size > 0)}
			description={
				<span ref={description} tabIndex={-1}>
					Public links serve only this version and the files below. Nothing else in the workspace
					reaches visitors.
				</span>
			}
			onConfirm={() => {
				if (!review) return;
				submit({
					version_id: review.version_id,
					expected_publication_id: review.publication?.publication_id ?? null,
					approved_integrations: chosenIntegrations,
					files: review.files.flatMap(({ path, sha256 }) =>
						chosen.has(path) ? [{ path, sha256 }] : [],
					),
				});
			}}
		>
			{!review && <ReviewStatus error={preview.error} retry={reload} />}
			{review && (
				<div className="flex flex-col gap-3 text-sm">
					<p className="text-muted-foreground">
						Version saved {formatAbsolute(review.saved_at)}
						{review.commit && <> at commit {review.commit.slice(0, 7)}</>}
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
									onPress={() => setSelection(new Set(review.files.map((file) => file.path)))}
								>
									Select all
								</Button>
								<Button
									variant="ghost"
									size="sm"
									isDisabled={chosen.size === 0}
									onPress={() => setSelection(new Set())}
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
					<IntegrationsReviewSection
						review={review}
						integrationsOptIn={integrationsOptIn}
						selected={selected}
						setSelectedIds={(ids) =>
							setRevisions(ids && selectedRevisions(review.integrations, (id) => ids.has(id)))
						}
						publishing={publishing}
					/>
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
				(conflict ? (
					<div role="alert" className="text-sm text-destructive">
						{conflict.message}{' '}
						{conflict.code !== 'PUBLICATION_DAMAGED' && (
							<Button variant="ghost" onPress={reload}>
								Reload review
							</Button>
						)}
					</div>
				) : (
					<ChangeError error={publish.error} onRetry={() => void retryPublish()} />
				))}
		</ConfirmDialog>
	);
}
