import { BoundedLruMap, createSlidingWindowBudget, weakMemo } from '@marimo-hub/core';
import type { PublicAppsConfig } from '../context';

// Request budgets are per instance. Sandbox budgets live in PublicAdmissionStore.

export const MAX_TRACKED_CLIENTS = 4_096;
export const MAX_CONCURRENT_WAITERS = 16;
const WINDOW_MS = 60_000;

// A visitor resolves once per load, starts once, long-polls every 15 s (at most once a second when
// waiters are full), and heartbeats every 30 s. These leave room for a few dozen visitors behind
// one NAT address. Each is a burst size and a refill rate per minute.
export const CLIENT_REQUESTS_PER_MINUTE = {
	resolve: 120,
	start: 120,
	current: 3_600,
	heartbeat: 240,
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
	if (!hop || hop.length > 64) return 'unknown';
	try {
		if (!hop.includes(':'))
			return /^[0-9.]+$/.test(hop) ? new URL(`http://${hop}`).hostname : 'unknown';
		const address = new URL(`http://[${hop}]`).hostname.slice(1, -1);
		const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(address);
		if (mapped) {
			const words = mapped.slice(1).map((word) => Number.parseInt(word, 16));
			return words.flatMap((word) => [word >> 8, word & 255]).join('.');
		}
		const [left, right] = address.split('::');
		const head = left ? left.split(':') : [];
		const tail = right ? right.split(':') : [];
		return `${[...head, ...Array<string>(8 - head.length - tail.length).fill('0'), ...tail]
			.slice(0, 4)
			.join(':')}::/64`;
	} catch {
		return 'unknown';
	}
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
	known: new BoundedLruMap<string, boolean>(MAX_TRACKED_CLIENTS),
	discovery: createSlidingWindowBudget<'lookup'>({ windowMs: WINDOW_MS, limit: 600 }),
	published: createSlidingWindowBudget<'lookup'>({ windowMs: WINDOW_MS, limit: 1200 }),
	starts: { active: 0 },
	perClient: createClientLimiter(),
	discoveryClients: createClientLimiter(),
	waiters: { active: 0 },
}));
