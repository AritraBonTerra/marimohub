import { afterEach, onTestFinished, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthProvider } from '@/context/AuthContext';
import { ThemeProvider } from '@/context/ThemeContext';
import { publicAppKeys } from '@/api/publicApps';
import { PublicAppLinkPage } from './PublicAppPage';

function renderPublicRoute(initialEntry: string, basename = '/') {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={client}>
			<MemoryRouter basename={basename} initialEntries={[initialEntry]}>
				<ThemeProvider>
					<AuthProvider>
						<PublicAppLinkPage />
					</AuthProvider>
				</ThemeProvider>
			</MemoryRouter>
		</QueryClientProvider>,
	);
	return client;
}

describe('PublicAppLinkPage', () => {
	it.each(['/', '/app/'])('resolves once and renders a public app under %s', async (base) => {
		const tag = document.createElement('base');
		tag.href = base;
		document.head.append(tag);
		onTestFinished(() => tag.remove());
		const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes('/api/v1/theme')) {
				return Response.json({ success: true, data: {} });
			}
			if (url.includes('/api/v1/me')) {
				return Response.json(
					{ success: false, error: { code: 'UNAUTHORIZED', message: 'Login' } },
					{ status: 401 },
				);
			}
			if (url.includes('/api/public/v1/apps/team/sales')) {
				return Response.json({
					success: true,
					data: {
						slug: 'team/sales',
						title: 'Public Sales App',
						heartbeat_interval_seconds: 30,
						startup_timeout_seconds: 60,
					},
				});
			}
			if (url.includes('/api/public/v1/visits')) {
				return Response.json({
					success: true,
					data: {
						slug: 'team/sales',
						status: 'running',
						sandbox_url: 'https://sb-123.sandbox.example.net/',
						visit_token: 'v1.opaque-token',
						heartbeat_interval_seconds: 30,
						startup_timeout_seconds: 60,
					},
				});
			}
			return Response.json(
				{ success: false, error: { code: 'NOT_FOUND', message: 'Not found' } },
				{ status: 404 },
			);
		});
		vi.stubGlobal('fetch', fetchMock);

		renderPublicRoute(`${base}app/team/sales`, base);

		await waitFor(() => {
			expect(screen.getByTitle('Public Sales App').tagName).toBe('IFRAME');
		});
		expect(
			fetchMock.mock.calls
				.filter(([url]) => String(url).includes('/api/public/v1/apps/'))
				.map(([url]) => String(url)),
		).toEqual([`${base}api/public/v1/apps/team/sales`]);
		expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
		expect(screen.queryByText('Back to apps')).toBeNull();
		expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/v1/capabilities'))).toBe(
			false,
		);
	});

	it('falls back to SignIn on 404 so private and missing links keep the login flow', async () => {
		const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes('/api/v1/theme')) {
				return Response.json({ success: true, data: {} });
			}
			if (url.includes('/api/v1/me')) {
				return Response.json(
					{ success: false, error: { code: 'UNAUTHORIZED', message: 'Login' } },
					{ status: 401 },
				);
			}
			return Response.json(
				{
					success: false,
					error: { code: 'NOT_FOUND', message: 'App link not found' },
				},
				{ status: 404 },
			);
		});
		vi.stubGlobal('fetch', fetchMock);

		renderPublicRoute('/app/private-app');

		await waitFor(() => {
			expect(screen.getByRole('button', { name: /sign in/i })).toBeTruthy();
		});
		expect(screen.getByText(/isn’t publicly available/)).toBeVisible();
		expect(screen.queryByTitle('Public Sales App')).toBeNull();
	});

	describe('when the visit stops being valid', () => {
		beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
		afterEach(() => vi.useRealTimers());

		async function openThenLoseVisit(stillPublic: boolean, secondsRemaining?: number) {
			let lost = false;
			const app = {
				slug: 'team/sales',
				title: 'Public Sales App',
				heartbeat_interval_seconds: 30,
				startup_timeout_seconds: 60,
			};
			const visit = {
				...app,
				status: 'running',
				sandbox_url: 'https://sb-123.sandbox.example.net/',
				visit_token: 'v1.opaque-token',
				session_seconds_remaining: secondsRemaining,
			};
			vi.stubGlobal(
				'fetch',
				vi.fn(async (input: RequestInfo | URL) => {
					const url = String(input);
					const ok = (data: object) => Response.json({ success: true, data });
					if (url.includes('/api/v1/theme')) return ok({});
					if (url.includes('/public/v1/apps/') && (!lost || stillPublic)) return ok(app);
					if (url.includes('/visits') && !(lost && url.includes('/heartbeat'))) return ok(visit);
					return Response.json(
						{ success: false, error: { code: 'NOT_FOUND', message: 'Not found' } },
						{ status: 404 },
					);
				}),
			);
			renderPublicRoute('/app/team/sales');
			await screen.findByTitle('Public Sales App');
			lost = true;
			await act(() => vi.advanceTimersByTimeAsync(30_000));
		}

		it('offers Open app for an ended session and reopens it', async () => {
			await openThenLoseVisit(true);
			expect(await screen.findByText('This app session has ended.')).toBeVisible();
			expect(screen.queryByText(/no longer publicly available/)).toBeNull();
			expect(screen.queryByTitle('Public Sales App')).toBeNull();
			fireEvent.click(screen.getByRole('button', { name: 'Open app' }));
			expect(await screen.findByTitle('Public Sales App')).toBeVisible();
		});

		it('explains a session that reached its time limit', async () => {
			await openThenLoseVisit(true, 5);
			expect(await screen.findByText(/reached its time limit/)).toBeVisible();
			expect(screen.getByRole('button', { name: 'Open app' })).toBeVisible();
		});

		it('gives notice five minutes before the session ends, not on arrival', async () => {
			const app = {
				slug: 'team/sales',
				title: 'Public Sales App',
				heartbeat_interval_seconds: 30,
				startup_timeout_seconds: 60,
			};
			const endsAt = Date.now() + 7 * 60_000;
			vi.stubGlobal(
				'fetch',
				vi.fn(async (input: RequestInfo | URL) => {
					const url = String(input);
					const ok = (data: object) => Response.json({ success: true, data });
					if (url.includes('/api/v1/theme')) return ok({});
					if (url.includes('/public/v1/apps/')) return ok(app);
					return ok({
						...app,
						status: 'running',
						sandbox_url: 'https://sb-123.sandbox.example.net/',
						visit_token: 'v1.opaque-token',
						session_seconds_remaining: Math.floor((endsAt - Date.now()) / 1000),
					});
				}),
			);
			renderPublicRoute('/app/team/sales');
			await screen.findByTitle('Public Sales App');
			await act(() => vi.advanceTimersByTimeAsync(110_000));
			expect(screen.queryByText(/This session ends at/)).toBeNull();
			await act(() => vi.advanceTimersByTimeAsync(15_000));
			expect(screen.getByText(/This session ends at/)).toBeVisible();
			expect(screen.getByTitle('Public Sales App')).toBeVisible();
		});

		it('keeps the visit mounted when a background lookup fails', async () => {
			let offline = false;
			let starts = 0;
			const app = {
				slug: 'team/sales',
				title: 'Public Sales App',
				heartbeat_interval_seconds: 30,
				startup_timeout_seconds: 60,
			};
			vi.stubGlobal(
				'fetch',
				vi.fn(async (input: RequestInfo | URL) => {
					const url = String(input);
					const ok = (data: object) => Response.json({ success: true, data });
					if (url.includes('/api/v1/theme')) return ok({});
					if (offline) throw new TypeError('offline');
					if (url.includes('/public/v1/apps/')) return ok(app);
					if (url.endsWith('/visits')) starts++;
					return ok({
						...app,
						status: 'running',
						sandbox_url: 'https://sb-123.sandbox.example.net/',
						visit_token: 'v1.opaque-token',
					});
				}),
			);
			const client = renderPublicRoute('/app/team/sales');
			await screen.findByTitle('Public Sales App');
			const refetch = () =>
				act(async () => {
					await client.refetchQueries({ queryKey: publicAppKeys.resolve('team/sales') });
					await vi.advanceTimersByTimeAsync(10);
				});
			offline = true;
			await refetch();
			expect(client.getQueryState(publicAppKeys.resolve('team/sales'))?.status).toBe('error');
			expect(screen.getByTitle('Public Sales App')).toBeVisible();
			offline = false;
			await refetch();
			expect(screen.getByTitle('Public Sales App')).toBeVisible();
			expect(starts).toBe(1);
		});

		it('shows the revoked message once the link is private', async () => {
			await openThenLoseVisit(false);
			expect(await screen.findByText('This app is no longer publicly available')).toBeVisible();
			expect(screen.queryByRole('button', { name: 'Open app' })).toBeNull();
		});
	});
});
