import { describe, expect, it } from 'vitest';
import { createClientLimiter, MAX_TRACKED_CLIENTS, publicClientKey } from './publicAppLimits';

const MINUTE = 60_000;
const T0 = 1_800_000_000_000 - (1_800_000_000_000 % MINUTE);

describe('publicClientKey', () => {
	it.each([
		['203.0.113.7', '203.0.113.7'],
		['::FFFF:203.0.113.7', '203.0.113.7'],
		['::ffff:cb00:7107', '203.0.113.7'],
		['2001:0DB8:00:1:2:3:4:5', '2001:db8:0:1::/64'],
		['2001:db8:0:1::9', '2001:db8:0:1::/64'],
		['::1', '0:0:0:0::/64'],
		['10.0.0.1, 198.51.100.2 , 203.0.113.7', '203.0.113.7'],
		[undefined, 'unknown'],
		['', 'unknown'],
		['203.0.113.7, ', 'unknown'],
	])('keys %j as %j', (header, key) => {
		expect(publicClientKey(header)).toBe(key);
	});

	it('bounds the key length', () => {
		expect(publicClientKey('x'.repeat(10_000))).toBe('unknown');
	});
});

describe('createClientLimiter', () => {
	const limits = { resolve: 3, start: 3, current: 4, heartbeat: 3, leave: 3 };

	it('refuses a client over its burst with an exact Retry-After, and keeps others independent', () => {
		const limiter = createClientLimiter(limits);
		for (let i = 0; i < 3; i++) expect(limiter.consume('a', 'start', T0)).toBeUndefined();
		// One token refills every 20 s at 3 per minute.
		expect(limiter.consume('a', 'start', T0)).toBe(20);
		expect(limiter.consume('a', 'start', T0 + 19_000)).toBe(1);
		expect(limiter.consume('a', 'start', T0 + 20_000)).toBeUndefined();
		expect(limiter.consume('b', 'start', T0)).toBeUndefined();
		expect(limiter.consume('a', 'resolve', T0)).toBeUndefined();
	});

	it('admits a request once a full token has refilled, despite denied requests in between', () => {
		const limiter = createClientLimiter({ ...limits, start: 30 });
		for (let i = 0; i < 30; i++) limiter.consume('a', 'start', T0);
		expect(limiter.consume('a', 'start', T0 + 1)).toBe(2);
		expect(limiter.consume('a', 'start', T0 + 1_026)).toBe(1);
		expect(limiter.consume('a', 'start', T0 + 2_000)).toBeUndefined();
	});

	it('refills at the per-minute rate and never above the burst', () => {
		const limiter = createClientLimiter(limits);
		for (let i = 0; i < 4; i++) limiter.consume('a', 'current', T0);
		expect(limiter.consume('a', 'current', T0 + 30_000)).toBeUndefined();
		expect(limiter.consume('a', 'current', T0 + 30_000)).toBeUndefined();
		expect(limiter.consume('a', 'current', T0 + 30_000)).toBe(15);
		for (let i = 0; i < 4; i++)
			expect(limiter.consume('a', 'current', T0 + 10 * MINUTE)).toBeUndefined();
		expect(limiter.consume('a', 'current', T0 + 10 * MINUTE)).toBe(15);
	});

	it('tracks every route of a client in one bounded entry', () => {
		const small = createClientLimiter(limits, 4);
		for (let i = 0; i < 100; i++)
			for (const route of ['resolve', 'start', 'current', 'heartbeat', 'leave'] as const)
				small.consume(`client-${i}`, route, T0);
		expect(small.tracked()).toBe(4);

		const limiter = createClientLimiter();
		for (let i = 0; i < MAX_TRACKED_CLIENTS + 500; i++) {
			limiter.consume(`client-${i}`, 'start', T0);
			limiter.consume(`client-${i}`, 'current', T0);
		}
		expect(limiter.tracked()).toBe(MAX_TRACKED_CLIENTS);
	});
});
