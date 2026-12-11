import { z } from 'zod';
import { useQuery } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { withBasePath } from '@/lib/basePath';

export const PUBLIC_VISIT_TOKEN_HEADER = 'X-MH-Visit-Token';

const timing = z.object({
	slug: z.string(),
	heartbeat_interval_seconds: z.number().positive(),
	startup_timeout_seconds: z.number().positive(),
});
const appInfo = timing.extend({ title: z.string() });
const appVisit = timing.extend({
	status: z.enum(['starting', 'running', 'ended']),
	sandbox_url: z.string().nullable(),
	visit_token: z.string(),
});
const publicError = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

export type PublicAppInfo = z.infer<typeof appInfo>;
export type PublicAppVisit = z.infer<typeof appVisit>;

export class PublicAppApiError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly code: string,
		/** Seconds to wait before retrying, from a throttled response's `Retry-After`. */
		readonly retryAfterSeconds?: number,
	) {
		super(message);
		this.name = 'PublicAppApiError';
	}
}

export function isPublicAppNotFound(error: unknown): boolean {
	return error instanceof PublicAppApiError && error.status === 404;
}

function encodeSlugPath(slug: string): string {
	return slug
		.split('/')
		.map((segment) => encodeURIComponent(segment))
		.join('/');
}

async function parsePublicResponse<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		body = null;
	}
	if (response.ok) {
		const parsed = z.object({ success: z.literal(true), data: schema }).safeParse(body);
		if (parsed.success) return parsed.data.data;
	}
	const err = publicError.safeParse(body).data?.error;
	const retryAfter = Number(response.headers.get('retry-after'));
	throw new PublicAppApiError(
		err?.message ?? 'Unable to open this app right now.',
		response.status,
		err?.code ?? 'UNKNOWN',
		Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
	);
}

export const publicAppKeys = {
	resolve: (slug: string) => ['public-apps', 'resolve', slug] as const,
};

export async function resolvePublicApp(slug: string, signal?: AbortSignal): Promise<PublicAppInfo> {
	const url = withBasePath(`/api/public/v1/apps/${encodeSlugPath(slug)}`);
	const response = await fetch(url, {
		method: 'GET',
		credentials: 'omit',
		headers: { Accept: 'application/json' },
		signal,
	});
	return parsePublicResponse(response, appInfo);
}

const bootPublicLookups = new WeakMap<QueryClient, Map<string, Promise<PublicAppInfo>>>();

export function prefetchPublicApp(client: QueryClient, slug: string) {
	if (!slug) return;
	const lookups = bootPublicLookups.get(client) ?? new Map<string, Promise<PublicAppInfo>>();
	bootPublicLookups.set(client, lookups);
	if (!lookups.has(slug)) {
		const pending = resolvePublicApp(slug);
		lookups.set(slug, pending);
		void pending.catch(() => {});
	}
	return lookups.get(slug)!;
}

export function usePublicAppQuery(slug: string, enabled = true) {
	return useQuery({
		queryKey: publicAppKeys.resolve(slug),
		enabled: enabled && slug.length > 0,
		queryFn: ({ signal }) => resolvePublicApp(slug, signal),
		retry: false,
		staleTime: 0,
		gcTime: 0,
	});
}

export async function startPublicAppVisit(
	slug: string,
	signal?: AbortSignal,
): Promise<PublicAppVisit> {
	const response = await fetch(withBasePath('/api/public/v1/visits'), {
		method: 'POST',
		credentials: 'same-origin',
		headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
		body: JSON.stringify({ slug }),
		signal,
	});
	return parsePublicResponse(response, appVisit);
}

export async function pollPublicAppVisit(
	visitToken: string,
	waitSeconds = 15,
	signal?: AbortSignal,
): Promise<PublicAppVisit> {
	const response = await fetch(
		withBasePath(`/api/public/v1/visits/current?wait=${encodeURIComponent(String(waitSeconds))}`),
		{
			method: 'GET',
			credentials: 'same-origin',
			headers: {
				Accept: 'application/json',
				[PUBLIC_VISIT_TOKEN_HEADER]: visitToken,
			},
			signal,
		},
	);
	return parsePublicResponse(response, appVisit);
}

export async function heartbeatPublicAppVisit(
	visitToken: string,
	signal?: AbortSignal,
): Promise<PublicAppVisit> {
	const response = await fetch(withBasePath('/api/public/v1/visits/heartbeat'), {
		method: 'POST',
		credentials: 'same-origin',
		headers: {
			Accept: 'application/json',
			[PUBLIC_VISIT_TOKEN_HEADER]: visitToken,
		},
		signal,
	});
	return parsePublicResponse(response, appVisit);
}

export function leavePublicAppVisit(visitToken: string): void {
	void fetch(withBasePath('/api/public/v1/visits/leave'), {
		method: 'POST',
		credentials: 'same-origin',
		keepalive: true,
		headers: {
			Accept: 'application/json',
			[PUBLIC_VISIT_TOKEN_HEADER]: visitToken,
		},
	}).catch(() => {});
}
