import { Button } from '@/components/ui/Button';
import { Callout } from '@/components/ui/Callout';
import { LoaderCircle } from 'lucide-react';
import type { usePublishPreviewQuery } from '@/api/deepLinks';

type Preview = ReturnType<typeof usePublishPreviewQuery>;
export const INTEGRATIONS_WARNING =
	'Visitors can make this notebook’s approved queries run with the project’s integration credentials.';

export function ReviewStatus({ error, retry }: { error: Error | null; retry: () => void }) {
	if (error)
		return (
			<div role="alert" className="text-sm text-destructive">
				Could not load files and integrations. {error.message}{' '}
				<Button variant="ghost" onPress={retry}>
					Try again
				</Button>
			</div>
		);
	return (
		<output className="flex items-center gap-2 text-sm">
			<LoaderCircle aria-hidden className="size-4 animate-spin" />
			Loading files and integrations…
		</output>
	);
}

/** Shown apart from the section below, which can start out of view. */
export function BlockedIntegrationsWarning({
	review,
	integrationsOptIn,
}: {
	review: NonNullable<Preview['data']>;
	integrationsOptIn: boolean;
}) {
	const approved = review.publication?.approved_integrations ?? [];
	const changed = approved.filter(
		(entry) =>
			!review.integrations.some((live) => live.id === entry.id && live.revision === entry.revision),
	);
	if (!review.integrations_blocked && changed.length === 0) return null;
	return (
		<Callout variant="warning">
			Public links that need these integrations are blocked.
			{!integrationsOptIn && approved.length > 0
				? ' Project integrations are disabled on this deployment.'
				: changed.length > 0
					? ` Changed or removed: ${changed.map((entry) => entry.name).join(', ')}. Review the current revisions before publishing.`
					: ' Review the integrations before publishing.'}
		</Callout>
	);
}

export function IntegrationsReviewSection({
	review,
	integrationsOptIn,
	publishing,
	selected,
	setSelectedIds,
}: {
	review: NonNullable<Preview['data']>;
	integrationsOptIn: boolean;
	publishing: boolean;
	selected: Set<string>;
	setSelectedIds: (ids: Set<string> | null) => void;
}) {
	const approved = review.publication?.approved_integrations ?? [];
	const gateClosed = !integrationsOptIn && approved.length > 0;
	return (
		<>
			{gateClosed && (
				<label className="flex gap-2 text-sm">
					<input
						type="checkbox"
						aria-label="Remove all integration approvals and publish without credentials"
						checked={selected.size === 0}
						disabled={publishing}
						onChange={(event) => setSelectedIds(event.target.checked ? new Set() : null)}
					/>
					Remove all integration approvals and publish without credentials
				</label>
			)}
			{integrationsOptIn && (
				<fieldset
					className="flex flex-col gap-2 rounded-md border p-3 text-sm"
					disabled={publishing}
				>
					<legend className="font-medium">Project integrations</legend>
					{review.integrations.length === 0 && (
						<p>No enabled project-scoped integrations configured.</p>
					)}
					{review.integrations.map((entry) => (
						<label key={entry.id} className="flex items-center gap-2">
							<input
								type="checkbox"
								aria-label={`${entry.name} (${entry.kind})`}
								checked={selected.has(entry.id)}
								onChange={(event) => {
									const next = new Set(selected);
									if (event.target.checked) next.add(entry.id);
									else next.delete(entry.id);
									setSelectedIds(next);
								}}
							/>
							{entry.name} ({entry.kind})
						</label>
					))}
					{review.integrations.some((entry) => selected.has(entry.id)) && (
						<Callout variant="warning">{INTEGRATIONS_WARNING} Use read-only credentials.</Callout>
					)}
				</fieldset>
			)}
		</>
	);
}
