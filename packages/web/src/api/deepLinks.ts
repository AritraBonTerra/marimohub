import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { apiClient, apiData } from './client';
import { appKeys } from './queryKeys';

export const deepLinkKeys = {
	resolve: (slug: string) => ['deep-links', 'resolve', slug] as const,
	list: (pid: string, nid: string) => ['deep-links', 'list', pid, nid] as const,
	publication: (pid: string, nid: string) => ['deep-links', 'publication', pid, nid] as const,
	publishPreview: (pid: string, nid: string) =>
		['deep-links', 'publish-preview', pid, nid] as const,
};

function resolveAppLink(client: QueryClient, slug: string, signal?: AbortSignal) {
	return apiData(
		apiClient.GET('/api/v1/deep-links/{slug}', { params: { path: { slug } }, signal }),
	).then((link) => {
		if (link.app && !signal?.aborted) {
			client.setQueryData(
				appKeys.detail(link.target.project_id, link.target.notebook_id),
				link.app,
			);
		}
		return link;
	});
}

type BootLookups = Map<string, ReturnType<typeof resolveAppLink>>;

// Consume boot lookups once: revisiting a slug must resolve its current target.
const bootLookups = new WeakMap<QueryClient, BootLookups>();

export function prefetchAppLink(client: QueryClient, slug: string) {
	const lookups: BootLookups = bootLookups.get(client) ?? new Map();
	bootLookups.set(client, lookups);
	if (!lookups.has(slug)) {
		const pending = resolveAppLink(client, slug);
		lookups.set(slug, pending);
		void pending.catch(() => {});
	}
	return lookups.get(slug)!;
}

function takeBootAppLink(client: QueryClient, slug: string) {
	const lookups = bootLookups.get(client);
	const pending = lookups?.get(slug);
	lookups?.delete(slug);
	return pending;
}

export function useDeepLinkQuery(slug: string) {
	const client = useQueryClient();
	return useQuery({
		queryKey: deepLinkKeys.resolve(slug),
		// Reading context.signal opts into cancellation; boot lookups must survive StrictMode.
		queryFn: (context) =>
			takeBootAppLink(client, slug) ?? resolveAppLink(client, slug, context.signal),
		staleTime: 0,
		gcTime: 0,
	});
}

export function useDeepLinksQuery(pid: string, nid: string) {
	return useQuery({
		queryKey: deepLinkKeys.list(pid, nid),
		queryFn: ({ signal }) =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/deep-links', {
					params: { path: { pid, nid } },
					signal,
				}),
			),
		staleTime: 0,
		gcTime: 0,
	});
}

export function useRegisterDeepLink(pid: string, nid: string) {
	const client = useQueryClient();
	return useMutation({
		meta: { suppressErrorToast: true },
		mutationFn: (slug: string) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/deep-links', {
					params: { path: { pid, nid } },
					body: { slug },
				}),
			),
		onSuccess: () => client.invalidateQueries({ queryKey: ['deep-links'] }),
	});
}

export function useUpdateDeepLinkAccess(pid: string, nid: string) {
	const client = useQueryClient();
	return useMutation({
		meta: { suppressErrorToast: true },
		mutationFn: ({
			slug,
			registration_id,
			expected_grant_id,
			access,
		}: {
			slug: string;
			registration_id: string;
			expected_grant_id: string | null;
			access: { mode: 'inherit' | 'public' };
		}) =>
			apiData(
				apiClient.PATCH('/api/v1/projects/{pid}/notebooks/{nid}/deep-links/{slug}', {
					params: { path: { pid, nid, slug } },
					body: { registration_id, expected_grant_id, access },
				}),
			),
		// A failed request may have saved the change; see TEARDOWN_INCOMPLETE.
		onSettled: () => client.invalidateQueries({ queryKey: ['deep-links'] }),
	});
}

export function useRenameDeepLink(pid: string, nid: string) {
	const client = useQueryClient();
	return useMutation({
		meta: { suppressErrorToast: true },
		mutationFn: ({
			slug,
			registration_id,
			new_slug,
		}: {
			slug: string;
			registration_id: string;
			new_slug: string;
		}) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/deep-links/{slug}/rename', {
					params: { path: { pid, nid, slug } },
					body: { registration_id, new_slug },
				}),
			),
		// A failed request may have saved the rename; see TEARDOWN_INCOMPLETE.
		onSettled: () => client.invalidateQueries({ queryKey: ['deep-links'] }),
	});
}

export function useReleaseDeepLink(pid: string, nid: string) {
	const client = useQueryClient();
	return useMutation({
		meta: { suppressErrorToast: true },
		mutationFn: ({ slug, registration_id }: { slug: string; registration_id: string }) =>
			apiData(
				apiClient.DELETE('/api/v1/projects/{pid}/notebooks/{nid}/deep-links/{slug}', {
					params: { path: { pid, nid, slug }, query: { registration_id } },
				}),
			),
		onSettled: () => client.invalidateQueries({ queryKey: ['deep-links'] }),
	});
}

export const fetchPublication = (pid: string, nid: string, signal?: AbortSignal) =>
	apiData(
		apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/deep-links/publication', {
			params: { path: { pid, nid } },
			signal,
		}),
	);

/** The publication every public link of the notebook serves; null before the first publish. */
export function usePublicationQuery(pid: string, nid: string, enabled: boolean) {
	return useQuery({
		queryKey: deepLinkKeys.publication(pid, nid),
		queryFn: ({ signal }) => fetchPublication(pid, nid, signal),
		enabled,
		staleTime: 0,
		gcTime: 0,
	});
}

/**
 * Hashes every eligible workspace file, so it is fetched only while a review is open, and only
 * reloaded on request so the list never changes under the owner.
 */
export function usePublishPreviewQuery(pid: string, nid: string, enabled: boolean) {
	return useQuery({
		queryKey: deepLinkKeys.publishPreview(pid, nid),
		queryFn: ({ signal }) =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/deep-links/publish-preview', {
					params: { path: { pid, nid } },
					signal,
				}),
			),
		enabled,
		staleTime: 0,
		gcTime: 0,
		retry: false,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
	});
}

export function usePublishNotebook(pid: string, nid: string) {
	const client = useQueryClient();
	return useMutation({
		meta: { suppressErrorToast: true },
		mutationFn: (body: {
			expected_publication_id: string | null;
			approved_integrations: { id: string; name: string; kind: string; revision: string }[];
			version_id: string;
			files: { path: string; sha256: string }[];
		}) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/deep-links/publication', {
					params: { path: { pid, nid } },
					body,
				}),
			),
		// Not the review: after a drift 409 the owner reloads it explicitly.
		onSettled: () => client.invalidateQueries({ queryKey: deepLinkKeys.publication(pid, nid) }),
	});
}
