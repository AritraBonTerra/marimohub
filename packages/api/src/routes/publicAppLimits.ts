import { BoundedLruMap, createSlidingWindowBudget, weakMemo } from '@marimo-hub/core';
import type { PublicAppsConfig } from '../context';

// Limits are in memory, so they apply per hub instance; the deployment runs one (maxScale=1).

export const MAX_TRACKED_CLIENTS = 4_096;
export const MAX_CONCURRENT_WAITERS = 16;
const WINDOW_MS = 60_000;

// A visitor resolves once per load, starts once, long-polls every 15 s (at most once a second when
// waiters are full), and heartbeats every 30 s. These leave room for a few dozen visitors behind
// one NAT address. Each is a burst size and a refill rate per minute.
export const CLIENT_REQUESTS_PER_MINUTE = {
	resolve: 120,
	start: 30,
	current: 240,
	heartbeat: 120,
	leave: 120,
} as const;

export type PublicAppRoute = keyof typeof CLIENT_REQUESTS_PER_MINUTE;

/**
 * Assumes exactly one trusted proxy (Cloud Run) that appends the connecting address as the last
 * hop; earlier hops are client-controlled. A CDN or load balancer in front would make the last hop
 * its own address and needs a trusted hop count instead. Requests without the header share one key.
 */
export function publicClientKey(forwardedFor: string | undefined): string {
	const hop = forwardedFor?.split(',').at(-1)?.trim();
	return hop ? hop.slice(0, 64) : 'unknown';
}

/** Integer credits: a request costs WINDOW_MS, and each millisecond adds the route's limit. */
interface Bucket {
	credits: number;
	at: number;
}

export interface ClientLimiter {
	/** Counts one request, or returns the Retry-After seconds when the client is over budget. */
	consume(client: string, route: PublicAppRoute, now?: number): number | undefined;
	tracked(): number;
}

/**
 * A token bucket per client and route: each route allows a burst of its per-minute limit and
 * refills at that rate, so Retry-After is exact. One bounded map holds every client's buckets,
 * so memory stays constant per client and bounded overall.
 */
export function createClientLimiter(
	limits: Record<PublicAppRoute, number> = CLIENT_REQUESTS_PER_MINUTE,
	maxClients = MAX_TRACKED_CLIENTS,
): ClientLimiter {
	const clients = new BoundedLruMap<string, Partial<Record<PublicAppRoute, Bucket>>>(maxClients);
	return {
		consume(client, route, now = Date.now()) {
			const limit = limits[route];
			const capacity = limit * WINDOW_MS;
			const buckets = clients.get(client) ?? {};
			clients.set(client, buckets);
			const prior = buckets[route];
			const credits = prior
				? Math.min(capacity, prior.credits + (now - prior.at) * limit)
				: capacity;
			if (credits < WINDOW_MS) {
				buckets[route] = { credits, at: now };
				return Math.max(1, Math.ceil((WINDOW_MS - credits) / limit / 1000));
			}
			buckets[route] = { credits: credits - WINDOW_MS, at: now };
			return;
		},
		tracked: () => clients.size,
	};
}

/** One set per public-apps config, so each configured hub (and each test) has its own limits. */
export const publicAppLimits = weakMemo((_config: PublicAppsConfig) => ({
	resolve: createSlidingWindowBudget<'resolve'>({ windowMs: WINDOW_MS, limit: 600 }),
	startPerSlug: createSlidingWindowBudget<string>({ windowMs: WINDOW_MS, limit: 120 }),
	perClient: createClientLimiter(),
	waiters: { active: 0 },
}));
