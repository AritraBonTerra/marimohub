import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usePublicAppVisit } from './usePublicAppVisit';

const SLUG = 'team/sales';
const HEARTBEAT_MS = 30_000;
const SANDBOX_URL = 'https://sb-1.sandbox.example.net/';

type Reply = { status: number; data?: object; retryAfter?: number } | 'offline' | 'pending';
type Call = 'start' | 'poll' | 'heartbeat' | 'leave' | 'resolve';

const visit = (
	status: 'starting' | 'running' | 'ended',
	token = 'v1.first',
	secondsRemaining?: number,
): Reply => ({
	status: 200,
	data: {
		slug: SLUG,
		status,
		sandbox_url: status === 'running' ? SANDBOX_URL : null,
		visit_token: token,
		session_seconds_remaining: secondsRemaining,
		heartbeat_interval_seconds: HEARTBEAT_MS / 1000,
		startup_timeout_seconds: 60,
	},
});
const NOT_FOUND: Reply = { status: 404 };
const PUBLIC: Reply = {
	status: 200,
	data: { slug: SLUG, title: 'Test', heartbeat_interval_seconds: 30, startup_timeout_seconds: 60 },
};

/** Each call takes its next scripted reply; the last one repeats. */
function stubApi(script: Partial<Record<Call, Reply[]>>) {
	const calls: { call: Call; token: string | null }[] = [];
	const classify = (url: string): Call => {
		if (url.includes('/apps/')) return 'resolve';
		if (url.includes('/visits/current')) return 'poll';
		if (url.includes('/visits/heartbeat')) return 'heartbeat';
		return url.includes('/visits/leave') ? 'leave' : 'start';
	};
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const call = classify(String(input));
			calls.push({ call, token: new Headers(init?.headers).get('X-MH-Visit-Token') });
			const replies = script[call] ?? [];
			const reply = replies.length > 1 ? replies.shift()! : (replies[0] ?? visit('running'));
			if (reply === 'pending') return new Promise<Response>(() => {});
			if (reply === 'offline') throw new TypeError('Failed to fetch');
			return Response.json(
				reply.status === 200
					? { success: true, data: reply.data }
					: { success: false, error: { code: 'ERROR', message: 'Request failed' } },
				{
					status: reply.status,
					headers: reply.retryAfter ? { 'Retry-After': String(reply.retryAfter) } : undefined,
				},
			);
		}),
	);
	return calls;
}

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

async function openApp() {
	const view = renderHook(() => usePublicAppVisit(SLUG));
	await advance(0);
	return view;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe('usePublicAppVisit', () => {
	it('confirms a warm visit after two transient failures and resumes normal heartbeats', async () => {
		const calls = stubApi({
			heartbeat: [{ status: 503, retryAfter: 7 }, 'offline', visit('running', 'renewed')],
		});
		const { result } = await openApp();
		const beats = () => calls.filter(({ call }) => call === 'heartbeat');
		await advance(5_000);
		expect(beats()).toHaveLength(1);
		await advance(6_999);
		expect(beats()).toHaveLength(1);
		await advance(1);
		expect(beats()).toHaveLength(2);
		await advance(4_000);
		expect(beats()).toHaveLength(3);
		await advance(HEARTBEAT_MS);
		expect(beats()[3].token).toBe('renewed');
		expect(result.current).toMatchObject({ sandboxUrl: SANDBOX_URL, error: null, ended: null });
	});
	it.each([429, 503])('honours Retry-After on a %s start', async (status) => {
		const calls = stubApi({ start: [{ status, retryAfter: 7 }, visit('running')] });
		const { result } = await openApp();
		await advance(6_999);
		expect(calls).toHaveLength(1);
		await advance(1);
		expect(calls).toHaveLength(2);
		expect(result.current.sandboxUrl).toBe(SANDBOX_URL);
	});
	it('stops after three busy starts', async () => {
		const calls = stubApi({ start: [{ status: 429 }] });
		const { result } = await openApp();
		await advance(5_999);
		expect(calls).toHaveLength(2);
		await advance(60_000);
		expect(calls).toHaveLength(3);
		expect(result.current).toMatchObject({ isBusy: false, error: { code: 'ERROR' } });
	});
	it('does not retry a missing link', async () => {
		const calls = stubApi({ start: [NOT_FOUND], resolve: [NOT_FOUND] });
		const { result } = await openApp();
		expect(result.current.ended).toBe('revoked');
		expect(calls.map(({ call }) => call)).toEqual(['start', 'resolve']);
	});

	it('ends an expired session without restarting it, and reopens on request', async () => {
		const calls = stubApi({
			start: [visit('running'), visit('running', 'v1.second')],
			heartbeat: [NOT_FOUND, visit('running', 'v1.second')],
			resolve: [PUBLIC],
		});
		const { result } = await openApp();
		expect(result.current.sandboxUrl).toBe(SANDBOX_URL);

		await advance(HEARTBEAT_MS);
		expect(result.current).toMatchObject({ ended: 'ended', sandboxUrl: null, error: null });
		await advance(10 * HEARTBEAT_MS);
		expect(calls.map(({ call }) => call)).toEqual(['start', 'heartbeat', 'resolve']);

		act(() => result.current.start());
		await advance(HEARTBEAT_MS);
		expect(result.current).toMatchObject({ ended: null, sandboxUrl: SANDBOX_URL });
		expect(calls.slice(3)).toEqual([
			{ call: 'start', token: null },
			{ call: 'heartbeat', token: 'v1.second' },
		]);
	});

	it('reports a withdrawn link', async () => {
		stubApi({ heartbeat: [NOT_FOUND], resolve: [NOT_FOUND] });
		const { result } = await openApp();
		await advance(HEARTBEAT_MS);
		expect(result.current).toMatchObject({ ended: 'revoked', sandboxUrl: null });
	});

	it('keeps retrying while a laptop wakes without a network', async () => {
		stubApi({
			heartbeat: ['offline', NOT_FOUND],
			resolve: ['offline', { status: 503 }, PUBLIC],
		});
		const { result } = await openApp();
		for (const delay of [5_000, 2_000, 4_000]) {
			await advance(delay);
			expect(result.current).toMatchObject({ ended: null, error: null });
		}
		await advance(HEARTBEAT_MS);
		expect(result.current.ended).toBe('ended');
	});

	it('reports a link withdrawn during startup', async () => {
		stubApi({ start: [visit('starting')], poll: [NOT_FOUND], resolve: [NOT_FOUND] });
		const { result } = await openApp();
		expect(result.current).toMatchObject({
			ended: 'revoked',
			isProvisioning: false,
			sandboxUrl: null,
		});
	});

	it.each([
		{ name: 'is lost', poll: NOT_FOUND },
		{ name: 'stops', poll: visit('ended') },
	])('reports a failed start when the session $name before opening', async ({ poll }) => {
		stubApi({ start: [visit('starting')], poll: [poll], resolve: [PUBLIC] });
		const { result } = await openApp();
		expect(result.current).toMatchObject({
			ended: null,
			isProvisioning: false,
			error: { code: 'START_FAILED', message: 'This app couldn’t start. Try again.' },
		});
	});

	it('reports a start that outlasts the startup timeout', async () => {
		stubApi({ start: [visit('starting')], poll: [visit('starting')] });
		const { result } = await openApp();
		await advance(61_000);
		expect(result.current).toMatchObject({
			ended: null,
			error: { message: 'This app is taking too long to start. Try again.' },
		});
	});

	it.each([
		{ status: 429, isBusy: true },
		{ status: 503, isBusy: false },
	])('says the app is busy only while waiting out a 429: $status', async ({ status, isBusy }) => {
		stubApi({
			start: [{ status, retryAfter: 5 }, visit('starting')],
			poll: [{ status, retryAfter: 5 }, visit('running')],
		});
		const { result } = await openApp();
		expect(result.current).toMatchObject({ isBusy, isProvisioning: true });
		await advance(5_000);
		expect(result.current).toMatchObject({ isBusy, isProvisioning: true });
		await advance(5_000);
		expect(result.current).toMatchObject({ isBusy: false, sandboxUrl: SANDBOX_URL });
	});

	it.each([
		{ request: 'start', script: { start: [{ status: 429, retryAfter: 5 }, 'pending'] } },
		{
			request: 'poll',
			script: { start: [visit('starting')], poll: [{ status: 429, retryAfter: 5 }, 'pending'] },
		},
	] satisfies { request: string; script: Parameters<typeof stubApi>[0] }[])(
		'stops saying busy once the $request retry is under way',
		async ({ script }) => {
			stubApi(script);
			const { result } = await openApp();
			await advance(4_999);
			expect(result.current.isBusy).toBe(true);
			await advance(1);
			expect(result.current).toMatchObject({ isBusy: false, isProvisioning: true });
		},
	);

	it.each([
		{ secondsRemaining: 30, ended: 'expired' },
		{ secondsRemaining: 600, ended: 'ended' },
	])(
		'blames the time limit only once it is reached: $ended',
		async ({ secondsRemaining, ended }) => {
			stubApi({
				start: [visit('running', 'v1.first', secondsRemaining)],
				heartbeat: [visit('running', 'v1.next', secondsRemaining - 5), NOT_FOUND],
				resolve: [PUBLIC],
			});
			const { result } = await openApp();
			const endsAt = result.current.endsAt;
			expect(endsAt).toBe(Date.now() + secondsRemaining * 1000);
			await advance(5_000);
			expect(result.current.endsAt).toBe(endsAt);
			await advance(HEARTBEAT_MS);
			expect(result.current).toMatchObject({ ended, sandboxUrl: null });
		},
	);

	it('offers a retry when a startup 404 cannot be explained', async () => {
		stubApi({ start: [visit('starting')], poll: [NOT_FOUND], resolve: [{ status: 503 }] });
		const { result } = await openApp();
		expect(result.current).toMatchObject({
			ended: null,
			isProvisioning: false,
			error: { code: 'ERROR' },
		});
	});

	it('spaces startup polls that return at once', async () => {
		const calls = stubApi({
			start: [visit('starting')],
			poll: [visit('starting'), visit('starting'), visit('running')],
		});
		const { result } = await openApp();
		const polls = () => calls.filter(({ call }) => call === 'poll').length;
		expect(polls()).toBe(1);
		await advance(999);
		expect(polls()).toBe(1);
		await advance(1);
		expect(polls()).toBe(2);
		await advance(1_000);
		expect(polls()).toBe(3);
		expect(result.current.sandboxUrl).toBe(SANDBOX_URL);
	});

	it.each([429, 503])('retries startup poll status %s with the same visit', async (status) => {
		const calls = stubApi({
			start: [visit('starting')],
			poll: [{ status, retryAfter: 5 }, visit('running')],
		});
		const { result } = await openApp();
		const polls = () => calls.filter(({ call }) => call === 'poll');
		expect(polls()).toHaveLength(1);
		await advance(4_999);
		expect(polls()).toHaveLength(1);
		expect(result.current.error).toBeNull();
		await advance(1);
		expect(polls()).toHaveLength(2);
		expect(polls()[1].token).toBe('v1.first');
		expect(calls.filter(({ call }) => call === 'start')).toHaveLength(1);
		expect(result.current.sandboxUrl).toBe(SANDBOX_URL);
	});

	it('does not reuse a visit it is leaving', async () => {
		const calls = stubApi({
			start: [visit('starting'), visit('running', 'v1.second')],
			poll: [{ status: 500 }],
		});
		const { result } = await openApp();
		expect(result.current.error).not.toBeNull();
		act(() => result.current.start());
		await advance(0);
		expect(calls.slice(2)).toEqual([
			{ call: 'leave', token: 'v1.first' },
			{ call: 'start', token: null },
		]);
	});
});
