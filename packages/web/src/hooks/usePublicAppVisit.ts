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

type VisitEnd = 'revoked' | 'ended';

// The hub answers a poll at once when its long-poll slots are full, so startup polls are spaced.
const MIN_POLL_SPACING_MS = 1_000;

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

async function startWithRetry(slug: string, signal: AbortSignal) {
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
			await pause(retryDelay(error, failures), signal);
		}
	}
}

/** The API answers 404 for an expired session and a private link alike; the slug tells which. */
async function explainVisitError(
	error: unknown,
	slug: string,
	signal: AbortSignal,
): Promise<{ ended: VisitEnd } | { error: unknown }> {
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
	error: { code: string; message: string } | null;
	ended: VisitEnd | null;
	start: () => void;
}

export function usePublicAppVisit(slug: string, defaultHeartbeatSeconds = 30): PublicAppVisitState {
	const [sandboxUrl, setSandboxUrl] = useState<string | null>(null);
	const [isProvisioning, setIsProvisioning] = useState(true);
	const [error, setError] = useState<{ code: string; message: string } | null>(null);
	const [ended, setEnded] = useState<VisitEnd | null>(null);
	const [attempt, setAttempt] = useState(0);

	const heartbeatIntervalRef = useRef<number>(defaultHeartbeatSeconds);

	const start = useCallback(() => {
		setError(null);
		setEnded(null);
		setSandboxUrl(null);
		setIsProvisioning(true);
		setAttempt((count) => count + 1);
	}, []);

	useEffect(() => {
		const controller = new AbortController();
		let heartbeatTimer: number | undefined;
		let active = true;
		// Per attempt: reusing a visit would race the leave sent when its attempt is cleaned up.
		let visitToken: string | undefined;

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
			setEnded(reason);
		};

		const runHeartbeat = async () => {
			if (!active || !visitToken) return;
			try {
				const next = await heartbeatPublicAppVisit(visitToken, controller.signal);
				if (!active) return;
				failures = 0;
				visitToken = next.visit_token;
				heartbeatIntervalRef.current = next.heartbeat_interval_seconds;
				if (next.status === 'running' && next.sandbox_url) {
					setSandboxUrl(next.sandbox_url);
					scheduleHeartbeat();
				} else if (next.status === 'ended') {
					setSandboxUrl(null);
					setEnded('ended');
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

		const boot = async () => {
			try {
				let visit = await startWithRetry(slug, controller.signal);
				if (!active) return;
				visitToken = visit.visit_token;
				heartbeatIntervalRef.current = visit.heartbeat_interval_seconds;

				const deadline = Date.now() + visit.startup_timeout_seconds * 1000;
				let polledAt = Number.NEGATIVE_INFINITY;
				while (visit.status === 'starting' && Date.now() < deadline) {
					await pause(polledAt + MIN_POLL_SPACING_MS - Date.now(), controller.signal);
					if (!active) return;
					polledAt = Date.now();
					try {
						visit = await pollPublicAppVisit(visit.visit_token, 15, controller.signal);
					} catch (err) {
						if (!(err instanceof PublicAppApiError) || (err.status !== 429 && err.status !== 503))
							throw err;
						const waitMs = (err.retryAfterSeconds ?? 2) * 1000;
						if (Date.now() + waitMs >= deadline) throw err;
						await pause(waitMs, controller.signal);
						continue;
					}
					if (!active) return;
					visitToken = visit.visit_token;
					heartbeatIntervalRef.current = visit.heartbeat_interval_seconds;
				}

				if (!active) return;
				if (visit.status === 'running' && visit.sandbox_url) {
					setSandboxUrl(visit.sandbox_url);
					setIsProvisioning(false);
					scheduleHeartbeat(5_000);
				} else {
					setSandboxUrl(null);
					setIsProvisioning(false);
					setEnded('ended');
				}
			} catch (err) {
				if (!active || controller.signal.aborted) return;
				const failure = await explainVisitError(err, slug, controller.signal);
				if (!active) return;
				if ('ended' in failure) {
					endVisit(failure.ended);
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

	return { sandboxUrl, isProvisioning, error, ended, start };
}
