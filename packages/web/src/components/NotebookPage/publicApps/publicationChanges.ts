import type { usePublishPreviewQuery } from '@/api/deepLinks';

type Review = NonNullable<ReturnType<typeof usePublishPreviewQuery>['data']>;

export interface FileDetail {
	size_bytes: number;
	/** Against the active publication; only set for files about to be published. */
	status?: 'new' | 'changed';
}

/** What publishing `chosen` would change for visitors. */
export function publicationChanges(review: Review, chosen: ReadonlySet<string>) {
	const active = review.publication;
	const activeHashes = new Map(active?.files.map((file) => [file.path, file.sha256]));
	const required = [review.entry_notebook, ...(review.pyproject ? [review.pyproject] : [])];
	const included = [...required, ...review.files.filter((file) => chosen.has(file.path))];
	const includedPaths = new Set(included.map((file) => file.path));
	const available = new Set(review.files.map((file) => file.path));

	const details = new Map<string, FileDetail>();
	for (const { path, size_bytes } of review.files) details.set(path, { size_bytes });
	const counts = { new: 0, changed: 0 };
	for (const { path, size_bytes, sha256 } of included) {
		const previous = activeHashes.get(path);
		const status =
			!active || previous === sha256 ? undefined : previous === undefined ? 'new' : 'changed';
		if (status) counts[status] += 1;
		details.set(path, { size_bytes, status });
	}
	const removed: { path: string; unchecked: boolean }[] = [];
	for (const { path } of active?.files ?? []) {
		if (!includedPaths.has(path)) removed.push({ path, unchecked: available.has(path) });
	}

	return {
		details,
		removed,
		counts: { ...counts, removed: removed.length },
		totalFiles: included.length,
		totalBytes: included.reduce((sum, file) => sum + file.size_bytes, 0),
	};
}
