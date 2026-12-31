import { describe, expect, it } from 'vitest';
import { DeepLinkSlugSchema } from '@marimo-hub/core/deep-link-slug';
import { slugProblem } from './slugProblem';

describe('slugProblem', () => {
	it.each([
		['sales report', /Spaces/],
		['sales_report', /only letters/],
		['café', /only letters/],
		['a'.repeat(64), /at most 63/],
		['team/', /Start and end/],
		['team//sales', /Start and end/],
		['-team', /Start and end/],
	])('explains %j', (slug, message) => {
		expect(slugProblem(slug)).toMatch(message);
	});

	it('stays quiet for an empty name', () => {
		expect(slugProblem('')).toBeUndefined();
	});

	it('gives a reason exactly when the server would reject the name', () => {
		const alphabet = ['a', '0', '-', '/', '_', ' ', 'é', '\n'];
		const names = alphabet.flatMap((a) =>
			alphabet.flatMap((b) => [a, a + b, ...alphabet.map((c) => a + b + c)]),
		);
		for (const name of [...names, 'a'.repeat(63), 'a'.repeat(64), `a/${'b'.repeat(62)}`])
			expect(slugProblem(name) === undefined, JSON.stringify(name)).toBe(
				DeepLinkSlugSchema.safeParse(name).success,
			);
	});
});
