import { useCallback, useEffect, useRef, useState } from 'react';
import {
	heartbeatPublicAppVisit,
	isPublicAppNotFound,
	leavePublicAppVisit,
	pollPublicAppVisit,
	PublicAppApiError,
	resolvePublicApp,
	startPublicAppVisit,
} from '@/api/publicApps';
import type { PublicAppVisit } from '@/api/publicApps';

type VisitEnd = 'revoked' | 'ended' | 'expired';

// The hub answers a poll at once when its long-poll slots are full, so startup polls are spaced.
const MIN_POLL_SPACING_MS = 1_000;
// Covers rounding and network delay in the reported time left.
const DEADLINE_TOLERANCE_MS = 5_000;

function pause(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted || ms <= 0) return Promise.resolve();
	return new Promise((resolve) => {
		const onAbort = () => {
			window.clearTimeout(timer);
			resolve();
		};
		const timer = window.setTimeout(() => {
			signal.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		signal.addEventListener('abort', onAbort, { once: true });
	});
}

function retryDelay(error: unknown, failures: number) {
	const retryAfter = error instanceof PublicAppApiError ? error.retryAfterSeconds : undefined;
	return Math.max(retryAfter ?? 0, Math.min(30, 2 ** failures)) * 1000;
}

async function startWithRetry(slug: string, signal: AbortSignal, setBusy: (busy: boolean) => void) {
	for (let failures = 1; ; failures++) {
		signal.throwIfAborted();
		try {
			return await startPublicAppVisit(slug, signal);
		} catch (error) {
			if (
				failures >= 3 ||
				!(error instanceof PublicAppApiError) ||
				(error.status !== 429 && error.status !== 503)
			)
				throw error;
			setBusy(error.status === 429);
			await pause(retryDelay(error, failures), signal);
			// The retry can itself take a whole cold start.
			setBusy(false);
		}
	}
}

/** The API answers 404 for an expired session and a private link alike; the slug tells which. */
async function explainVisitError(
	error: unknown,
	slug: string,
	signal: AbortSignal,
): Promise<{ ended: 'revoked' | 'ended' } | { error: unknown }> {
	if (!isPublicAppNotFound(error)) return { error };
	try {
		await resolvePublicApp(slug, signal);
		return { ended: 'ended' };
	} catch (resolveError) {
		return isPublicAppNotFound(resolveError) ? { ended: 'revoked' } : { error: resolveError };
	}
}

export interface PublicAppVisitState {
	sandboxUrl: string | null;
	isProvisioning: boolean;
	/** Startup is waiting out a 429 before it retries. */
	isBusy: boolean;
	/** Local time (ms) when the shared session reaches its lifetime limit. */
	endsAt: number | null;
	error: { code: string; message: string } | null;
	ended: VisitEnd | null;
	start: () => void;
}

export function usePublicAppVisit(slug: string, defaultHeartbeatSeconds = 30): PublicAppVisitState {
	const [sandboxUrl, setSandboxUrl] = useState<string | null>(null);
	const [isProvisioning, setIsProvisioning] = useState(true);
	const [isBusy, setIsBusy] = useState(false);
	const [endsAt, setEndsAt] = useState<number | null>(null);
	const [error, setError] = useState<{ code: string; message: string } | null>(null);
	const [ended, setEnded] = useState<VisitEnd | null>(null);
	const [attempt, setAttempt] = useState(0);

	const heartbeatIntervalRef = useRef<number>(defaultHeartbeatSeconds);

	const start = useCallback(() => {
		setError(null);
		setEnded(null);
		setSandboxUrl(null);
		setIsProvisioning(true);
		setIsBusy(false);
		setEndsAt(null);
		setAttempt((count) => count + 1);
	}, []);

	useEffect(() => {
		const controller = new AbortController();
		let heartbeatTimer: number | undefined;
		let active = true;
		// Per attempt: reusing a visit would race the leave sent when its attempt is cleaned up.
		let visitToken: string | undefined;
		let deadline: number | undefined;

		const trackDeadline = ({ session_seconds_remaining: seconds }: PublicAppVisit) => {
			if (seconds === undefined) return;
			const next = Date.now() + seconds * 1000;
			if (deadline !== undefined && Math.abs(next - deadline) < DEADLINE_TOLERANCE_MS) return;
			deadline = next;
			setEndsAt(next);
		};
		const setBusy = (busy: boolean) => {
			if (active) setIsBusy(busy);
		};

		let failures = 0;
		const scheduleHeartbeat = (delayMs?: number) => {
			if (!active) return;
			const intervalMs = Math.max(5_000, heartbeatIntervalRef.current * 1000);
			heartbeatTimer = window.setTimeout(() => {
				void runHeartbeat();
			}, delayMs ?? intervalMs);
		};

		const endVisit = (reason: VisitEnd) => {
			visitToken = undefined;
			setSandboxUrl(null);
			setIsProvisioning(false);
			const expired =
				reason === 'ended' &&
				deadline !== undefined &&
				Date.now() >= deadline - DEADLINE_TOLERANCE_MS;
			setEnded(expired ? 'expired' : reason);
		};

		const runHeartbeat = async () => {
			if (!active || !visitToken) return;
			try {
				const next = await heartbeatPublicAppVisit(visitToken, controller.signal);
				if (!active) return;
				failures = 0;
				visitToken = next.visit_token;
				heartbeatIntervalRef.current = next.heartbeat_interval_seconds;
				trackDeadline(next);
				if (next.status === 'running' && next.sandbox_url) {
					setSandboxUrl(next.sandbox_url);
					scheduleHeartbeat();
				} else if (next.status === 'ended') {
					endVisit('ended');
				} else {
					scheduleHeartbeat();
				}
			} catch (err) {
				if (!active || controller.signal.aborted) return;
				const failure = await explainVisitError(err, slug, controller.signal);
				if (!active) return;
				if ('ended' in failure) endVisit(failure.ended);
				else scheduleHeartbeat(retryDelay(failure.error, ++failures));
			}
		};

		const failStart = (message: string) => {
			setSandboxUrl(null);
			setIsProvisioning(false);
			setError({ code: 'START_FAILED', message });
		};

		const boot = async () => {
			try {
				let visit = await startWithRetry(slug, controller.signal, setBusy);
				if (!active) return;
				trackDeadline(visit);
				visitToken = visit.visit_token;
				heartbeatIntervalRef.current = visit.heartbeat_interval_seconds;

				const startupDeadline = Date.now() + visit.startup_timeout_seconds * 1000;
				let polledAt = Number.NEGATIVE_INFINITY;
				while (visit.status === 'starting' && Date.now() < startupDeadline) {
					await pause(polledAt + MIN_POLL_SPACING_MS - Date.now(), controller.signal);
					if (!active) return;
					polledAt = Date.now();
					try {
						visit = await pollPublicAppVisit(visit.visit_token, 15, controller.signal);
					} catch (err) {
						if (!(err instanceof PublicAppApiError) || (err.status !== 429 && err.status !== 503))
							throw err;
						const waitMs = (err.retryAfterSeconds ?? 2) * 1000;
						if (Date.now() + waitMs >= startupDeadline) throw err;
						setBusy(err.status === 429);
						await pause(waitMs, controller.signal);
						setBusy(false);
						continue;
					}
					if (!active) return;
					trackDeadline(visit);
					visitToken = visit.visit_token;
					heartbeatIntervalRef.current = visit.heartbeat_interval_seconds;
				}

				if (!active) return;
				if (visit.status === 'running' && visit.sandbox_url) {
					setSandboxUrl(visit.sandbox_url);
					setIsProvisioning(false);
					scheduleHeartbeat(5_000);
				} else {
					failStart(
						visit.status === 'starting'
							? 'This app is taking too long to start. Try again.'
							: 'This app couldn’t start. Try again.',
					);
				}
			} catch (err) {
				if (!active || controller.signal.aborted) return;
				const failure = await explainVisitError(err, slug, controller.signal);
				if (!active) return;
				if ('ended' in failure) {
					if (failure.ended === 'revoked') endVisit('revoked');
					else {
						visitToken = undefined;
						failStart('This app couldn’t start. Try again.');
					}
					return;
				}
				setSandboxUrl(null);
				setIsProvisioning(false);
				if (failure.error instanceof PublicAppApiError) {
					setError({ code: failure.error.code, message: failure.error.message });
				} else {
					setError({ code: 'START_FAILED', message: 'Unable to open this app right now.' });
				}
			}
		};

		const onPageHide = () => {
			if (visitToken) leavePublicAppVisit(visitToken);
		};
		window.addEventListener('pagehide', onPageHide);
		void boot();

		return () => {
			active = false;
			controller.abort();
			if (heartbeatTimer !== undefined) window.clearTimeout(heartbeatTimer);
			window.removeEventListener('pagehide', onPageHide);
			if (visitToken) leavePublicAppVisit(visitToken);
		};
	}, [slug, attempt]);

	return {
		sandboxUrl,
		isProvisioning,
		isBusy: isBusy && isProvisioning,
		endsAt,
		error,
		ended,
		start,
	};
}
