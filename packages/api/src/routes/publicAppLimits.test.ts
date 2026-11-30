import { describe, expect, it } from 'vitest';
import { createClientBudget, MAX_TRACKED_CLIENTS, publicClientKey } from './publicAppLimits';

const MINUTE = 60_000;
const T0 = 1_800_000_000_000 - (1_800_000_000_000 % MINUTE);

describe('publicClientKey', () => {
	it.each([
		['203.0.113.7', '203.0.113.7'],
		['10.0.0.1, 198.51.100.2 , 203.0.113.7', '203.0.113.7'],
		[undefined, 'unknown'],
		['', 'unknown'],
		['203.0.113.7, ', 'unknown'],
	])('keys %j as %j', (header, key) => {
		expect(publicClientKey(header)).toBe(key);
	});

	it('bounds the key length', () => {
		expect(publicClientKey('x'.repeat(10_000))).toHaveLength(64);
	});
});

describe('createClientBudget', () => {
	it('refuses a client over its limit with a Retry-After, and keeps others independent', () => {
		const budget = createClientBudget(3);
		for (let i = 0; i < 3; i++) expect(budget.consume('a', T0 + 15_000)).toBeUndefined();
		expect(budget.consume('a', T0 + 15_000)).toBe(45);
		expect(budget.consume('b', T0 + 15_000)).toBeUndefined();
	});

	it('weights the previous minute by its remaining overlap', () => {
		const budget = createClientBudget(4);
		for (let i = 0; i < 4; i++) budget.consume('a', T0);
		// Half a minute later, half of the previous minute's 4 requests still count.
		expect(budget.consume('a', T0 + MINUTE + 30_000)).toBeUndefined();
		expect(budget.consume('a', T0 + MINUTE + 30_000)).toBeUndefined();
		expect(budget.consume('a', T0 + MINUTE + 30_000)).toBe(30);
		expect(budget.consume('a', T0 + 3 * MINUTE)).toBeUndefined();
	});

	it('never tracks more than its client bound', () => {
		const small = createClientBudget(1, 4);
		for (let i = 0; i < 100; i++) small.consume(`client-${i}`, T0);
		expect(small.tracked()).toBe(4);
		// The most recent clients are the ones kept.
		expect(small.consume('client-99', T0)).toBe(60);

		const budget = createClientBudget(1);
		for (let i = 0; i < MAX_TRACKED_CLIENTS + 500; i++) budget.consume(`client-${i}`, T0);
		expect(budget.tracked()).toBe(MAX_TRACKED_CLIENTS);
	});
});
