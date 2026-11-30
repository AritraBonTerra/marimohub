import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { onlineManager } from '@tanstack/react-query';
import { deepLinkKeys } from '@/api/deepLinks';
import { createTestQueryClient, jsonError, renderWithClient, setupUser } from '@/test/render';
import { AppLinksDialog } from './AppLinksDialog';

const saved = { slug: 'sales', registration_id: '01ARZ3NDEKTSV4RRFFQ69G5FAV' };
const ok = (data: unknown) =>
	new Response(JSON.stringify({ success: true, data }), {
		headers: { 'content-type': 'application/json' },
	});

function setup(
	canManage = true,
	conflict = false,
	failures: { list?: boolean; release?: boolean } = {},
	search = '',
) {
	let links = [saved];
	const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		if (init?.method === 'POST') {
			if (conflict)
				return new Response(
					JSON.stringify({
						success: false,
						error: { code: 'CONFLICT', message: 'This app slug is already registered' },
					}),
					{ status: 409, headers: { 'content-type': 'application/json' } },
				);
			const { slug } = JSON.parse(String(init.body)) as { slug: string };
			const link = { slug, registration_id: '01ARZ3NDEKTSV4RRFFQ69G5FAW' };
			links = [...links, link];
			return ok(link);
		}
		if (init?.method === 'DELETE') {
			if (failures.release) {
				failures.release = false;
				return new Response(
					JSON.stringify({
						success: false,
						error: { code: 'SERVICE_UNAVAILABLE', message: 'Removal unavailable' },
					}),
					{ status: 503, headers: { 'content-type': 'application/json' } },
				);
			}
			const url = new URL(
				input instanceof Request ? input.url : String(input),
				window.location.origin,
			);
			const slug = decodeURIComponent(url.pathname.split('/').at(-1)!);
			const registrationId = url.searchParams.get('registration_id');
			links = links.filter((link) => link.slug !== slug || link.registration_id !== registrationId);
			return ok(null);
		}
		if (failures.list) {
			failures.list = false;
			return new Response(
				JSON.stringify({
					success: false,
					error: { code: 'FORBIDDEN', message: 'Cannot load app links' },
				}),
				{ status: 403, headers: { 'content-type': 'application/json' } },
			);
		}
		return ok(links);
	});
	vi.stubGlobal('fetch', fetch);
	renderWithClient(
		<AppLinksDialog
			projectId="proj-1"
			notebookId="nb-1"
			canManage={canManage}
			search={search}
			onClose={() => {}}
		/>,
		{ toaster: true },
	);
	return fetch;
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('AppLinksDialog', () => {
	it('creates, copies, and removes a nested alias with encoded API requests', async () => {
		const user = setupUser();
		const writeText = vi.spyOn(navigator.clipboard, 'writeText');
		const fetch = setup();
		await user.type(screen.getByRole('textbox', { name: 'App slug' }), 'Team/Overview');
		expect(screen.getByText(`${window.location.origin}/app/team/overview`)).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Create app link' }));
		await user.click(await screen.findByRole('button', { name: 'Copy team/overview' }));
		expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/app/team/overview`);
		expect(
			screen.getByRole('link', { name: `${window.location.origin}/app/team/overview` }),
		).toHaveAttribute('href', '/app/team/overview');
		expect(fetch.mock.calls.find(([, init]) => init?.method === 'POST')?.[1]?.body).toBe(
			JSON.stringify({ slug: 'team/overview' }),
		);
		await user.click(screen.getByRole('button', { name: 'Remove team/overview' }));
		await waitFor(() =>
			expect(
				screen.queryByRole('button', { name: 'Remove team/overview' }),
			).not.toBeInTheDocument(),
		);
		expect(String(fetch.mock.calls.find(([, init]) => init?.method === 'DELETE')?.[0])).toContain(
			'/deep-links/team%2Foverview?registration_id=',
		);
		expect(screen.getByRole('button', { name: 'Copy sales' })).toBeInTheDocument();
	});

	it.each([
		'',
		'/team',
		'team/',
		'team//overview',
		'team/../overview',
		'team/./overview',
		'team/-overview',
		'team/overview-',
		'team/over_view',
		'team/over view',
		'team\\overview',
		'team/%2f',
		'team/é',
		'team/overview?x=1',
		'team/overview#x',
		`a/${'b'.repeat(62)}`,
	])('does not submit invalid slug %j', async (slug) => {
		const fetch = setup();
		const input = screen.getByRole('textbox', { name: 'App slug' });
		fireEvent.change(input, { target: { value: slug } });
		expect(screen.getByRole('button', { name: 'Create app link' })).toBeDisabled();
		fireEvent.submit(input.closest('form')!);
		expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
	});

	it('uses filtered parameters for alias navigation, copying, and previews without storing them', async () => {
		const user = setupUser();
		const writeText = vi.spyOn(navigator.clipboard, 'writeText');
		const base = document.createElement('base');
		base.href = `${window.location.origin}/hub/`;
		document.head.append(base);
		try {
			const fetch = setup(
				true,
				false,
				{},
				'?id=123&tag=one&tag=two&empty=&access_token=evil&%73ession_id=evil&theme=dark&__mh_path=studio%2Fdata%2F',
			);
			const search = '?id=123&tag=one&tag=two&empty=&__mh_path=studio%2Fdata%2F';
			const link = await screen.findByRole('link');
			expect(link).toHaveAttribute('href', `/hub/app/sales${search}`);
			expect(link).toHaveTextContent(`${window.location.origin}/hub/app/sales${search}`);
			await user.click(screen.getByRole('button', { name: 'Copy sales' }));
			expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/hub/app/sales${search}`);
			await user.type(screen.getByRole('textbox', { name: 'App slug' }), 'revenue');
			expect(
				screen.getByText(`${window.location.origin}/hub/app/revenue${search}`),
			).toBeInTheDocument();
			await user.click(screen.getByRole('button', { name: 'Create app link' }));
			await screen.findByRole('button', { name: 'Copy revenue' });
			expect(fetch.mock.calls.find(([, init]) => init?.method === 'POST')?.[1]?.body).toBe(
				JSON.stringify({ slug: 'revenue' }),
			);
		} finally {
			base.remove();
		}
	});

	it('lists aliases for readers without mutation controls', async () => {
		setup(false);
		expect(await screen.findByRole('link')).toHaveAttribute('href', '/app/sales');
		expect(screen.getByRole('button', { name: 'Copy sales' })).toBeInTheDocument();
		expect(screen.queryByRole('textbox', { name: 'App slug' })).not.toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Remove sales' })).not.toBeInTheDocument();
	});

	it('normalizes input and shows a newly registered alias', async () => {
		const user = setupUser();
		const fetch = setup();
		await user.type(screen.getByRole('textbox', { name: 'App slug' }), '  New-App  ');
		await user.click(screen.getByRole('button', { name: 'Create app link' }));
		expect(await screen.findByRole('button', { name: 'Copy new-app' })).toBeInTheDocument();
		expect(fetch.mock.calls.find(([, init]) => init?.method === 'POST')?.[1]?.body).toBe(
			JSON.stringify({ slug: 'new-app' }),
		);
	});

	it('shows global conflicts inline without also showing a toast', async () => {
		const user = setupUser();
		const errorToast = vi.spyOn(toast, 'error');
		setup(true, true);
		await user.type(screen.getByRole('textbox', { name: 'App slug' }), 'taken');
		await user.click(screen.getByRole('button', { name: 'Create app link' }));
		expect(await screen.findByRole('alert')).toHaveTextContent(
			'This app slug is already registered',
		);
		expect(screen.getByRole('textbox', { name: 'App slug' })).toHaveValue('taken');
		expect(errorToast).not.toHaveBeenCalled();
	});

	it('includes the registration ID when removing a link and explains immediate reuse', async () => {
		const user = setupUser();
		const fetch = setup();
		expect(screen.getByText(/Old shared URLs may then open another app/)).toBeInTheDocument();
		await user.click(await screen.findByRole('button', { name: 'Remove sales' }));
		await waitFor(() =>
			expect(screen.queryByRole('button', { name: 'Remove sales' })).not.toBeInTheDocument(),
		);
		const [url] = fetch.mock.calls.find(([, init]) => init?.method === 'DELETE')!;
		expect(String(url)).toContain(`/deep-links/sales?registration_id=${saved.registration_id}`);
	});
	it('shows a list failure and reloads aliases when retried', async () => {
		const user = setupUser();
		setup(true, false, { list: true });
		expect(await screen.findByRole('alert')).toHaveTextContent('Cannot load app links');
		expect(screen.queryByText('No app links yet.')).not.toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Try again' }));
		expect(await screen.findByRole('button', { name: 'Copy sales' })).toBeInTheDocument();
	});

	it('keeps the alias after a failed removal and permits retry', async () => {
		const user = setupUser();
		const fetch = setup(true, false, { release: true });
		await user.click(await screen.findByRole('button', { name: 'Remove sales' }));
		expect(await screen.findByText('Removal unavailable')).toBeInTheDocument();
		expect(screen.getByRole('link')).toHaveAttribute('href', '/app/sales');
		await user.click(screen.getByRole('button', { name: 'Remove sales' }));
		await waitFor(() =>
			expect(screen.queryByRole('button', { name: 'Remove sales' })).not.toBeInTheDocument(),
		);
		expect(fetch.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(2);
	});
	it.each([
		{
			action: 'make private',
			message: 'Public access is off. Some running sessions are still stopping.',
		},
		{
			action: 'remove',
			message: 'The app link is removed. Some running sessions are still stopping.',
		},
	])('retries stopping sessions after $action', async ({ action, message }) => {
		const user = setupUser();
		const requests: [string, unknown][] = [];
		let failing = true;
		let links = [{ ...saved, access: { mode: 'public' } }];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const method = init?.method ?? 'GET';
				if (method === 'PATCH' || method === 'DELETE') {
					requests.push([String(input), init?.body]);
					links = method === 'PATCH' ? [{ ...saved, access: { mode: 'inherit' } }] : [];
					return failing ? jsonError('TEARDOWN_INCOMPLETE', message, 503) : ok(links[0] ?? null);
				}
				return ok(String(input).includes('/deep-links') ? links : []);
			}),
		);
		renderWithClient(
			<AppLinksDialog projectId="proj-1" notebookId="nb-1" canManage onClose={() => {}} />,
			{ toaster: true },
		);
		if (action === 'remove')
			await user.click(await screen.findByRole('button', { name: 'Remove sales' }));
		else {
			await user.click(await screen.findByRole('button', { name: 'Make private' }));
			await user.click(await screen.findByRole('button', { name: 'Make private' }));
		}

		const alert = await screen.findByRole('alert');
		expect(alert).toHaveTextContent(message);
		if (action === 'remove')
			expect(await screen.findByText('No app links yet.')).toBeInTheDocument();
		else expect(await screen.findByText('Private')).toBeInTheDocument();

		failing = false;
		await user.click(screen.getByRole('button', { name: 'Try again' }));
		await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
		expect(requests).toHaveLength(2);
		expect(requests[1]).toEqual(requests[0]);
	});

	it('does not retry over a later change by another manager', async () => {
		const user = setupUser();
		const requests: string[] = [];
		let links = [{ ...saved, access: { mode: 'public' } }];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				if (init?.method === 'PATCH') {
					requests.push(String(input));
					links = [{ ...saved, access: { mode: 'inherit' } }];
					return jsonError(
						'TEARDOWN_INCOMPLETE',
						'Public access is off. Some running sessions are still stopping.',
						503,
					);
				}
				return ok(String(input).includes('/deep-links') ? links : []);
			}),
		);
		renderWithClient(
			<AppLinksDialog projectId="proj-1" notebookId="nb-1" canManage onClose={() => {}} />,
			{ toaster: true },
		);
		await user.click(await screen.findByRole('button', { name: 'Make private' }));
		await user.click(await screen.findByRole('button', { name: 'Make private' }));
		await screen.findByRole('alert');

		links = [{ ...saved, access: { mode: 'public' } }];
		await user.click(screen.getByRole('button', { name: 'Try again' }));
		await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
		expect(requests).toHaveLength(1);
	});

	it('keeps the retry when the links cannot be reloaded', async () => {
		const user = setupUser();
		let patches = 0;
		let listFails = false;
		const links = [{ ...saved, access: { mode: 'public' } }];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				if (init?.method === 'PATCH') {
					patches += 1;
					return jsonError(
						'TEARDOWN_INCOMPLETE',
						'Public access is off. Some running sessions are still stopping.',
						503,
					);
				}
				if (listFails && String(input).includes('/deep-links'))
					return jsonError('SERVICE_UNAVAILABLE', 'Unavailable', 503);
				return ok(String(input).includes('/deep-links') ? links : []);
			}),
		);
		renderWithClient(
			<AppLinksDialog projectId="proj-1" notebookId="nb-1" canManage onClose={() => {}} />,
			{ toaster: true },
		);
		await user.click(await screen.findByRole('button', { name: 'Make private' }));
		await user.click(await screen.findByRole('button', { name: 'Make private' }));
		await screen.findByText('Public access is off. Some running sessions are still stopping.');

		listFails = true;
		await user.click(screen.getByRole('button', { name: 'Try again' }));
		// The list's own error offers a reload next to the change's retry.
		await waitFor(() =>
			expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(2),
		);
		expect(patches).toBe(1);
		expect(
			screen.getByText('Public access is off. Some running sessions are still stopping.'),
		).toBeInTheDocument();
	});

	it('clears a failed create message when the slug changes', async () => {
		const user = setupUser();
		setup(true, true);
		await user.type(screen.getByRole('textbox', { name: 'App slug' }), 'taken');
		await user.click(screen.getByRole('button', { name: 'Create app link' }));
		expect(await screen.findByRole('alert')).toHaveTextContent(
			'This app slug is already registered',
		);
		await user.type(screen.getByRole('textbox', { name: 'App slug' }), '-new');
		expect(screen.queryByRole('alert')).not.toBeInTheDocument();
		expect(screen.getByRole('textbox', { name: 'App slug' })).toHaveValue('taken-new');
	});

	it('removes only the requested alias when a notebook has multiple links', async () => {
		const user = setupUser();
		setup();
		await user.type(screen.getByRole('textbox', { name: 'App slug' }), 'revenue');
		await user.click(screen.getByRole('button', { name: 'Create app link' }));
		expect(await screen.findByRole('button', { name: 'Copy revenue' })).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Remove sales' }));
		await waitFor(() =>
			expect(screen.queryByRole('button', { name: 'Remove sales' })).not.toBeInTheDocument(),
		);
		expect(screen.getByRole('button', { name: 'Copy revenue' })).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Remove revenue' })).toBeInTheDocument();
	});

	it('hides cached aliases while offline and refreshes the list after reconnecting', async () => {
		const client = createTestQueryClient();
		client.setQueryData(deepLinkKeys.list('proj-1', 'nb-1'), [saved]);
		const fetch = vi.fn(async () => ok([]));
		vi.stubGlobal('fetch', fetch);
		onlineManager.setOnline(false);
		const view = renderWithClient(
			<AppLinksDialog projectId="proj-1" notebookId="nb-1" canManage onClose={() => {}} />,
			{ client, toaster: false },
		);
		try {
			expect(screen.queryByRole('button', { name: 'Copy sales' })).not.toBeInTheDocument();
			expect(screen.getByText('Loading links…')).toBeInTheDocument();
			expect(fetch).not.toHaveBeenCalled();
			onlineManager.setOnline(true);
			expect(await screen.findByText('No app links yet.')).toBeInTheDocument();
			expect(screen.queryByRole('button', { name: 'Copy sales' })).not.toBeInTheDocument();
		} finally {
			view.unmount();
			onlineManager.setOnline(true);
		}
	});

	it('does not show cached aliases when a fresh lookup fails', async () => {
		const client = createTestQueryClient();
		client.setQueryData(deepLinkKeys.list('proj-1', 'nb-1'), [saved]);
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => jsonError('FORBIDDEN', 'Cannot load app links', 403)),
		);
		renderWithClient(
			<AppLinksDialog projectId="proj-1" notebookId="nb-1" canManage onClose={() => {}} />,
			{ client, toaster: false },
		);
		expect(await screen.findByRole('alert')).toHaveTextContent('Cannot load app links');
		expect(screen.queryByRole('button', { name: 'Copy sales' })).not.toBeInTheDocument();
		expect(screen.queryByText('No app links yet.')).not.toBeInTheDocument();
	});
});
