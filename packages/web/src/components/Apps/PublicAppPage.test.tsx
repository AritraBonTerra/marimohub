import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthProvider } from '@/context/AuthContext';
import { ThemeProvider } from '@/context/ThemeContext';
import { publicAppKeys } from '@/api/publicApps';
import { PublicAppLinkPage } from './PublicAppPage';

function renderPublicRoute(initialEntry: string) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={client}>
			<MemoryRouter initialEntries={[initialEntry]}>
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
	it('renders the isolated public app iframe without sign-in when the link is public', async () => {
		const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes('/api/v1/theme')) {
				return new Response(JSON.stringify({ success: true, data: {} }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				});
			}
			if (url.includes('/api/v1/me')) {
				return new Response(
					JSON.stringify({ success: false, error: { code: 'UNAUTHORIZED', message: 'Login' } }),
					{ status: 401, headers: { 'Content-Type': 'application/json' } },
				);
			}
			if (url.includes('/api/public/v1/apps/team/sales')) {
				return new Response(
					JSON.stringify({
						success: true,
						data: {
							slug: 'team/sales',
							title: 'Public Sales App',
							heartbeat_interval_seconds: 30,
							startup_timeout_seconds: 60,
						},
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } },
				);
			}
			if (url.includes('/api/public/v1/visits')) {
				return new Response(
					JSON.stringify({
						success: true,
						data: {
							slug: 'team/sales',
							status: 'running',
							sandbox_url: 'https://sb-123.sandbox.example.net/',
							visit_token: 'v1.opaque-token',
							heartbeat_interval_seconds: 30,
							startup_timeout_seconds: 60,
						},
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } },
				);
			}
			return new Response(
				JSON.stringify({ success: false, error: { code: 'NOT_FOUND', message: 'Not found' } }),
				{ status: 404, headers: { 'Content-Type': 'application/json' } },
			);
		});
		vi.stubGlobal('fetch', fetchMock);

		renderPublicRoute('/app/team/sales');

		await waitFor(() => {
			expect(screen.getByTitle('Public Sales App').tagName).toBe('IFRAME');
		});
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
				return new Response(JSON.stringify({ success: true, data: {} }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				});
			}
			if (url.includes('/api/v1/me')) {
				return new Response(
					JSON.stringify({ success: false, error: { code: 'UNAUTHORIZED', message: 'Login' } }),
					{ status: 401, headers: { 'Content-Type': 'application/json' } },
				);
			}
			return new Response(
				JSON.stringify({
					success: false,
					error: { code: 'NOT_FOUND', message: 'App link not found' },
				}),
				{ status: 404, headers: { 'Content-Type': 'application/json' } },
			);
		});
		vi.stubGlobal('fetch', fetchMock);

		renderPublicRoute('/app/private-app');

		await waitFor(() => {
			expect(screen.getByRole('button', { name: /sign in/i })).toBeTruthy();
		});
		expect(screen.queryByTitle('Public Sales App')).toBeNull();
	});

	describe('when the visit stops being valid', () => {
		beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
		afterEach(() => vi.useRealTimers());

		async function openThenLoseVisit(stillPublic: boolean) {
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
