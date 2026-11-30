import { BoundedLruMap, createSlidingWindowBudget, weakMemo } from '@marimo-hub/core';
import type { PublicAppsConfig } from '../context';

// Limits are in memory, so they apply per hub instance; the deployment runs one (maxScale=1).

export const MAX_TRACKED_CLIENTS = 4_096;
export const MAX_CONCURRENT_WAITERS = 16;
const WINDOW_MS = 60_000;

// A visitor resolves once per load, starts once, long-polls every 15 s (at most once a second when
// waiters are full), and heartbeats every 30 s. These leave room for a few dozen visitors behind
// one NAT address.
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

interface ClientWindow {
	start: number;
	current: number;
	previous: number;
}

export interface ClientBudget {
	/** Counts one request, or returns the Retry-After seconds when the client is over budget. */
	consume(client: string, now?: number): number | undefined;
	tracked(): number;
}

/**
 * Sliding-window counter: the previous minute's count weighted by its remaining overlap plus the
 * current minute's count. Constant memory per client, and at most `maxClients` clients.
 */
export function createClientBudget(limit: number, maxClients = MAX_TRACKED_CLIENTS): ClientBudget {
	const windows = new BoundedLruMap<string, ClientWindow>(maxClients);
	return {
		consume(client, now = Date.now()) {
			const start = now - (now % WINDOW_MS);
			const prior = windows.get(client);
			const window =
				prior?.start === start
					? prior
					: { start, current: 0, previous: prior?.start === start - WINDOW_MS ? prior.current : 0 };
			windows.set(client, window);
			const elapsed = now - start;
			if (window.previous * (1 - elapsed / WINDOW_MS) + window.current >= limit) {
				return Math.max(1, Math.ceil((WINDOW_MS - elapsed) / 1000));
			}
			window.current += 1;
			return;
		},
		tracked: () => windows.size,
	};
}

/** One set per public-apps config, so each configured hub (and each test) has its own limits. */
export const publicAppLimits = weakMemo((_config: PublicAppsConfig) => ({
	resolve: createSlidingWindowBudget<'resolve'>({ windowMs: WINDOW_MS, limit: 600 }),
	startPerSlug: createSlidingWindowBudget<string>({ windowMs: WINDOW_MS, limit: 120 }),
	perClient: {
		resolve: createClientBudget(CLIENT_REQUESTS_PER_MINUTE.resolve),
		start: createClientBudget(CLIENT_REQUESTS_PER_MINUTE.start),
		current: createClientBudget(CLIENT_REQUESTS_PER_MINUTE.current),
		heartbeat: createClientBudget(CLIENT_REQUESTS_PER_MINUTE.heartbeat),
		leave: createClientBudget(CLIENT_REQUESTS_PER_MINUTE.leave),
	} satisfies Record<PublicAppRoute, ClientBudget>,
	waiters: { active: 0 },
}));
