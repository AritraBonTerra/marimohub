import { deferred } from '@/test/deferred';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { onlineManager } from '@tanstack/react-query';
import { deepLinkKeys } from '@/api/deepLinks';
import { createTestQueryClient, jsonError, renderWithClient, setupUser } from '@/test/render';
import { AppLinksDialog } from './AppLinksDialog';

const saved = { slug: 'sales', registration_id: '01ARZ3NDEKTSV4RRFFQ69G5FAV' };
const ok = (data: unknown) => Response.json({ success: true, data });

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
				return Response.json(
					{
						success: false,
						error: { code: 'CONFLICT', message: 'This app slug is already registered' },
					},
					{ status: 409 },
				);
			const { slug } = JSON.parse(String(init.body)) as { slug: string };
			const link = { slug, registration_id: '01ARZ3NDEKTSV4RRFFQ69G5FAW' };
			links = [...links, link];
			return ok(link);
		}
		if (init?.method === 'DELETE') {
			if (failures.release) {
				failures.release = false;
				return Response.json(
					{
						success: false,
						error: { code: 'SERVICE_UNAVAILABLE', message: 'Removal unavailable' },
					},
					{ status: 503 },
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
			return Response.json(
				{
					success: false,
					error: { code: 'FORBIDDEN', message: 'Cannot load app links' },
				},
				{ status: 403 },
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
	it('removes a public link only after confirmation', async () => {
		const user = setupUser();
		const deletes: string[] = [];
		let links: object[] = [{ ...saved, access: { mode: 'public' } }];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				if (init?.method === 'DELETE') {
					deletes.push(String(input));
					links = [];
					return ok(null);
				}
				return ok(String(input).includes('/deep-links') ? links : []);
			}),
		);
		renderWithClient(
			<AppLinksDialog projectId="proj-1" notebookId="nb-1" canManage onClose={() => {}} />,
		);
		await user.click(await screen.findByRole('button', { name: 'Remove sales' }));
		const confirm = await screen.findByRole('dialog', { name: 'Remove public link?' });
		expect(confirm).toHaveTextContent(`${window.location.origin}/app/sales`);
		await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
		expect(deletes).toEqual([]);

		await user.click(screen.getByRole('button', { name: 'Remove sales' }));
		await user.click(await screen.findByRole('button', { name: 'Remove link' }));
		expect(await screen.findByText('No app links yet.')).toBeInTheDocument();
		expect(deletes).toHaveLength(1);
		expect(deletes[0]).toContain(`/deep-links/sales?registration_id=${saved.registration_id}`);
		await waitFor(() =>
			expect(document.activeElement?.closest('[role="dialog"]')).toBe(
				screen.getByRole('dialog', { name: 'App links' }),
			),
		);
	});

	it('explains an invalid name when creating and renaming', async () => {
		const user = setupUser();
		setup();
		const create = screen.getByRole('textbox', { name: 'App slug' });
		await user.type(create, 'sales_q1');
		expect(create).toHaveAccessibleDescription('Use only letters, digits, hyphens, and /.');
		await user.clear(create);
		expect(create).toBeValid();

		await user.click(await screen.findByRole('button', { name: 'Rename sales' }));
		const rename = screen.getByRole('textbox', { name: 'New slug for sales' });
		await user.type(rename, '/');
		expect(rename).toHaveAccessibleDescription(/Start and end each part/);

		for (const input of [create, rename]) {
			await user.clear(input);
			await user.click(input);
			await user.paste('a'.repeat(64));
			expect(input).toHaveValue('a'.repeat(64));
			expect(input).toHaveAccessibleDescription('Use at most 63 characters.');
		}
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
		if (action === 'remove') {
			await user.click(await screen.findByRole('button', { name: 'Remove sales' }));
			await user.click(await screen.findByRole('button', { name: 'Remove link' }));
		} else {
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

	it('renames a link, showing a taken slug inline and the new URL afterwards', async () => {
		const user = setupUser();
		const renames: [string, unknown][] = [];
		let links = [saved];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				if (init?.method === 'POST') {
					const body = JSON.parse(String(init.body)) as { new_slug: string };
					renames.push([String(input), body]);
					if (body.new_slug === 'taken')
						return jsonError('CONFLICT', 'This app slug is already registered', 409);
					links = [{ slug: body.new_slug, registration_id: '01ARZ3NDEKTSV4RRFFQ69G5FAW' }];
					return ok(links[0]);
				}
				return ok(String(input).includes('/deep-links') ? links : []);
			}),
		);
		renderWithClient(
			<AppLinksDialog projectId="proj-1" notebookId="nb-1" canManage onClose={() => {}} />,
			{ toaster: true },
		);
		await user.click(await screen.findByRole('button', { name: 'Rename sales' }));
		const input = screen.getByRole('textbox', { name: 'New slug for sales' });
		expect(input).toHaveValue('sales');
		expect(screen.getByText(/Old URLs stop working/)).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Rename' })).toBeDisabled();
		await user.clear(input);
		await user.type(input, 'Taken');
		await user.click(screen.getByRole('button', { name: 'Rename' }));
		expect(await screen.findByRole('alert')).toHaveTextContent(
			'This app slug is already registered',
		);

		await user.clear(input);
		await user.type(input, 'team/sales');
		expect(screen.queryByRole('alert')).not.toBeInTheDocument();
		expect(screen.getByText(`${window.location.origin}/app/team/sales`)).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Rename' }));
		expect(await screen.findByRole('button', { name: 'Copy team/sales' })).toBeInTheDocument();
		expect(screen.queryByRole('textbox', { name: /New slug/ })).not.toBeInTheDocument();
		expect(renames).toHaveLength(2);
		expect(renames[1][0]).toContain('/deep-links/sales/rename');
		expect(renames[1][1]).toEqual({
			registration_id: saved.registration_id,
			new_slug: 'team/sales',
		});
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

describe('AppLinksDialog publication review', () => {
	const hash = (char: string) => char.repeat(64);
	const file = (path: string, sha256: string, preselected: boolean) => ({
		path,
		sha256,
		size_bytes: 4,
		preselected,
	});
	const integration = { id: 'integration', name: 'analytics', kind: 'postgres', revision: 'rev1' };
	const previewFor = (helpersHash: string) => ({
		version_id: 'ver_2',
		commit: null,
		saved_at: '2026-11-30T10:00:00.000Z',
		entry_notebook: { path: 'notebook.py', sha256: hash('e'), size_bytes: 4 },
		pyproject: { path: 'pyproject.toml', sha256: hash('f'), size_bytes: 4 },
		files: [
			file('data.csv', hash('d'), false),
			file('helpers.py', helpersHash, true),
			file('other.csv', hash('o'), false),
		],
		publication: null,
		integrations: [integration],
		limits: { max_files: 50, max_file_bytes: 1, max_total_bytes: 1 },
	});
	const published = {
		publication_id: '01ARZ3NDEKTSV4RRFFQ69G5FAX',
		approved_integrations: [integration],
		notebook_id: 'nb-1',
		version_id: 'ver_1',
		commit: 'abcdef1234567890',
		entry_notebook: 'notebook.py',
		files: [{ path: 'notebook.py', sha256: hash('e'), size_bytes: 4 }],
		published_by: 'user-1',
		published_at: '2026-11-29T10:00:00.000Z',
		version_saved_at: '2026-11-29T09:00:00.000Z',
	};

	function setup({
		publication = null as typeof published | null,
		links = [saved] as { slug: string; registration_id: string; access?: object }[],
		drift = false,
		damaged = false,
		integrations = [integration],
		blocked = false,
		allowIntegrations = true,
		publicationFails = false,
		labeled = false,
		notebookFails = false,
		teardownIncomplete = false,
		files = undefined as ReturnType<typeof file>[] | undefined,
	} = {}) {
		const state = {
			publication,
			links,
			version: 'ver_2',
			preview: undefined as Promise<Response> | undefined,
		};
		let publicationLookups = 0;
		const failing = { notebook: notebookFails };
		const posts: unknown[] = [];
		const patches: unknown[] = [];
		let previews = 0;
		let drifting = drift;
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const { pathname } = new URL(
					input instanceof Request ? input.url : String(input),
					window.location.origin,
				);
				const method = init?.method ?? 'GET';
				if (pathname.endsWith('/deep-links/publication') && method === 'POST') {
					posts.push(JSON.parse(String(init?.body)));
					if (damaged)
						return jsonError('PUBLICATION_DAMAGED', 'Publication requires operator repair.', 409);
					if (drifting) {
						drifting = false;
						return jsonError(
							'CONFLICT',
							'helpers.py changed since it was reviewed. Review the publication again.',
							409,
						);
					}
					if (teardownIncomplete)
						return jsonError(
							'TEARDOWN_INCOMPLETE',
							'The publication is active. Some running sessions are still stopping.',
							503,
						);
					return ok(published);
				}
				if (pathname.endsWith('/deep-links/publication')) {
					publicationLookups += 1;
					return publicationFails
						? jsonError('SERVICE_UNAVAILABLE', 'Unavailable', 503)
						: ok(state.publication);
				}
				if (pathname.endsWith('/deep-links/publish-preview')) {
					if (state.preview) return state.preview;
					return ok({
						...previewFor(hash(++previews === 1 ? 'a' : 'b')),
						version_id: state.version,
						...(files ? { files } : {}),
						integrations,
						integrations_blocked: blocked,
						publication: state.publication,
					});
				}
				if (method === 'PATCH') {
					patches.push({ path: pathname, ...(JSON.parse(String(init?.body)) as object) });
					return ok({ ...saved, access: { mode: 'public' } });
				}
				if (pathname.endsWith('/deep-links')) return ok(state.links);
				if (pathname.endsWith('/capabilities'))
					return ok({
						public_app_links: { available: true, allow_project_integrations: allowIntegrations },
					});
				if (pathname.endsWith('/notebooks/nb-1') && failing.notebook)
					return jsonError('SERVICE_UNAVAILABLE', 'Unavailable', 503);
				if (pathname.endsWith('/notebooks/nb-1'))
					return ok({
						meta: labeled ? { security_labels: ['restricted'] } : {},
						source: { current_version_id: 'ver_2' },
					});
				if (pathname.endsWith('/projects/proj-1')) return ok({ id: 'proj-1' });
				return ok([]);
			}),
		);
		const { client } = renderWithClient(
			<AppLinksDialog projectId="proj-1" notebookId="nb-1" canManage onClose={() => {}} />,
			{ toaster: true },
		);
		return {
			client,
			posts,
			patches,
			previews: () => previews,
			publicationLookups: () => publicationLookups,
			failing,
			state,
		};
	}

	it('withholds consent while the integration review loads or fails, including cached previews', async () => {
		const user = setupUser();
		const t = setup();
		const pending = deferred<Response>();
		t.state.preview = pending.promise;
		await screen.findByText(/Not published yet/);
		t.client.setQueryData(deepLinkKeys.publishPreview('proj-1', 'nb-1'), {
			...previewFor(hash('a')),
			integrations: [],
		});
		await user.click(screen.getByRole('button', { name: 'Make public' }));
		await screen.findByText(/Loading files and integrations/);
		const expectBlocked = () => {
			expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
			expect(screen.queryByText(/No enabled project-scoped/)).not.toBeInTheDocument();
			expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
		};
		expectBlocked();
		pending.resolve(jsonError('SERVICE_UNAVAILABLE', 'Review unavailable', 503));
		expect(await screen.findByRole('alert')).toHaveTextContent('Review unavailable');
		expectBlocked();
		t.state.preview = undefined;
		await user.click(screen.getByRole('button', { name: 'Try again' }));
		expect(await screen.findByRole('checkbox', { name: 'analytics (postgres)' })).not.toBeChecked();
		expect(screen.getByRole('button', { name: 'Publish' })).toBeEnabled();
		expect(t.posts).toEqual([]);
	});

	it('refetches changed files and versions on reopen', async () => {
		const user = setupUser();
		const t = setup({ publication: published });
		await user.click(await screen.findByRole('button', { name: 'Publish latest' }));
		await user.click(await screen.findByRole('checkbox', { name: 'data.csv' }));
		await user.click(screen.getByRole('button', { name: 'Cancel' }));
		t.state.version = 'ver_3';
		await user.click(await screen.findByRole('button', { name: 'Publish latest' }));
		expect(await screen.findByRole('checkbox', { name: 'data.csv' })).not.toBeChecked();
		expect(t.previews()).toBe(2);
		await user.click(screen.getByRole('button', { name: 'Publish' }));
		await waitFor(() =>
			expect(t.posts[0]).toMatchObject({
				version_id: 'ver_3',
				files: [{ path: 'helpers.py', sha256: hash('b') }],
			}),
		);
	});

	it.each(['version', 'publication'])(
		'resets file and integration choices on a new %s',
		async (change) => {
			const user = setupUser();
			const t = setup({ publication: published });
			await user.click(await screen.findByRole('button', { name: 'Publish latest' }));
			await user.click(await screen.findByRole('checkbox', { name: 'data.csv' }));
			await user.click(screen.getByRole('checkbox', { name: 'analytics (postgres)' }));
			t.client.setQueryData(deepLinkKeys.publishPreview('proj-1', 'nb-1'), {
				...previewFor(hash('a')),
				version_id: change === 'version' ? 'ver_3' : 'ver_2',
				publication:
					change === 'publication' ? { ...published, publication_id: 'other' } : published,
			});
			await waitFor(() =>
				expect(screen.getByRole('checkbox', { name: 'data.csv' })).not.toBeChecked(),
			);
			expect(screen.getByRole('checkbox', { name: 'analytics (postgres)' })).toBeChecked();
		},
	);
	it('selects and clears every workspace file at once', async () => {
		const user = setupUser();
		const t = setup();
		expect(await screen.findByText(/Not published yet/)).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Make public' }));
		await screen.findByRole('checkbox', { name: 'helpers.py' });
		expect(screen.getByText('1 of 3 selected')).toBeInTheDocument();

		await user.click(screen.getByRole('button', { name: 'Clear' }));
		for (const name of ['data.csv', 'helpers.py', 'other.csv'])
			expect(screen.getByRole('checkbox', { name })).not.toBeChecked();

		await user.click(screen.getByRole('button', { name: 'Select all' }));
		expect(screen.getByText('3 of 3 selected')).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Publish' }));
		await waitFor(() =>
			expect(t.posts).toEqual([
				{
					version_id: 'ver_2',
					expected_publication_id: null,
					approved_integrations: [],
					files: [
						{ path: 'data.csv', sha256: hash('d') },
						{ path: 'helpers.py', sha256: hash('a') },
						{ path: 'other.csv', sha256: hash('o') },
					],
				},
			]),
		);
	});

	it('shows files as folders whose checkbox selects every file below it', async () => {
		const user = setupUser();
		const t = setup({
			files: [
				file('helpers.py', hash('a'), true),
				file('data/raw/a.csv', hash('1'), false),
				file('data/raw/b.csv', hash('2'), false),
				file('data/c.csv', hash('3'), false),
				file('lib/util.py', hash('4'), true),
			],
		});
		expect(await screen.findByText(/Not published yet/)).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Make public' }));
		const data = await screen.findByRole('checkbox', { name: 'data/' });
		// Folders come first and only the one holding a preselected file starts expanded.
		expect(
			within(screen.getByRole('group', { name: 'Workspace files' }))
				.getAllByRole('checkbox')
				.map((box) => box.getAttribute('aria-label'))
				.filter(Boolean),
		).toEqual(['data/', 'lib/', 'lib/util.py', 'helpers.py']);
		expect(screen.getByRole('button', { name: 'data' })).toHaveAttribute('aria-expanded', 'false');
		expect(screen.getByRole('checkbox', { name: 'lib/' })).toBeChecked();
		expect(screen.getByText('2 of 5 selected')).toBeInTheDocument();

		await user.click(data);
		expect(data).toBeChecked();
		expect(screen.getByText('5 of 5 selected')).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'data' }));
		await user.click(screen.getByRole('button', { name: 'data/raw' }));
		expect(screen.getByRole('button', { name: 'data' })).toHaveAttribute('aria-expanded', 'true');
		await user.click(screen.getByRole('checkbox', { name: 'data/raw/a.csv' }));
		expect(data).toBePartiallyChecked();
		expect(screen.getByRole('checkbox', { name: 'data/raw/' })).toBePartiallyChecked();
		expect(screen.getByText('2/3')).toBeInTheDocument();

		await user.click(screen.getByRole('checkbox', { name: 'data/raw/' }));
		await user.click(data);
		expect(data).not.toBeChecked();
		expect(data).not.toBePartiallyChecked();
		await user.click(screen.getByRole('checkbox', { name: 'data/raw/b.csv' }));
		await user.click(screen.getByRole('button', { name: 'Publish' }));
		await waitFor(() =>
			expect(t.posts).toEqual([
				{
					version_id: 'ver_2',
					expected_publication_id: null,
					approved_integrations: [],
					files: [
						{ path: 'helpers.py', sha256: hash('a') },
						{ path: 'data/raw/b.csv', sha256: hash('2') },
						{ path: 'lib/util.py', sha256: hash('4') },
					],
				},
			]),
		);
	});

	it.each([true, false])(
		'publishes approvals with the reviewed files without changing grants (include %s)',
		async (include) => {
			const user = setupUser();
			const t = setup({
				publication: { ...published, version_id: 'ver_2' },
				links: [{ ...saved, access: { mode: 'public' } }],
			});
			await user.click(await screen.findByRole('button', { name: 'Review and republish' }));
			const optIn = await screen.findByRole('checkbox', {
				name: /analytics \(postgres\)/,
			});
			expect(optIn).toBeChecked();
			if (!include) await user.click(optIn);
			t.state.links = [{ ...saved, access: { mode: 'inherit' } }];
			await user.click(screen.getByRole('button', { name: 'Publish' }));
			await waitFor(() => expect(t.posts).toHaveLength(1));
			expect(t.posts[0]).toMatchObject({
				expected_publication_id: published.publication_id,
				approved_integrations: include ? [integration] : [],
			});
			expect(t.patches).toEqual([]);
		},
	);

	it('publishes exactly the checked files before making the first link public', async () => {
		const user = setupUser();
		const t = setup();
		expect(await screen.findByText(/Not published yet/)).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Make public' }));

		expect(await screen.findByRole('checkbox', { name: 'helpers.py' })).toBeChecked();
		expect(screen.getByRole('checkbox', { name: 'data.csv' })).not.toBeChecked();
		expect(screen.getByRole('checkbox', { name: 'other.csv' })).not.toBeChecked();
		expect(screen.getByText('notebook.py')).toBeInTheDocument();
		expect(screen.getByText('pyproject.toml')).toBeInTheDocument();
		await user.click(screen.getByRole('checkbox', { name: 'data.csv' }));
		await user.click(screen.getByRole('button', { name: 'Publish' }));

		await screen.findByRole('dialog', { name: 'Make app link public?' });
		expect(t.posts).toEqual([
			{
				version_id: 'ver_2',
				expected_publication_id: null,
				approved_integrations: [],
				files: [
					{ path: 'data.csv', sha256: hash('d') },
					{ path: 'helpers.py', sha256: hash('a') },
				],
			},
		]);
		await user.click(screen.getByRole('button', { name: 'Make public' }));
		await waitFor(() =>
			expect(t.patches).toEqual([
				{
					path: '/api/v1/projects/proj-1/notebooks/nb-1/deep-links/sales',
					registration_id: saved.registration_id,
					expected_grant_id: null,
					access: { mode: 'public' },
				},
			]),
		);
	});

	it('offers to publish when a link is public but nothing is published', async () => {
		const user = setupUser();
		setup({ links: [{ ...saved, access: { mode: 'public' } }] });
		await user.click(await screen.findByRole('button', { name: 'Publish' }));
		expect(await screen.findByRole('checkbox', { name: 'helpers.py' })).toBeChecked();
	});

	it('keeps Make public unavailable until the publication is known', async () => {
		const user = setupUser();
		setup({ publicationFails: true });
		await user.click(await screen.findByRole('button', { name: 'Reload publication' }));
		expect(screen.getByRole('button', { name: 'Make public' })).toBeDisabled();
	});

	it('explains and offers a reload when the notebook settings fail to load', async () => {
		const user = setupUser();
		const t = setup({ notebookFails: true });
		await user.click(await screen.findByRole('button', { name: 'Reload settings' }));
		expect(screen.getByRole('button', { name: 'Make public' })).toBeDisabled();
		expect(t.publicationLookups()).toBe(0);

		t.failing.notebook = false;
		await user.click(screen.getByRole('button', { name: 'Reload settings' }));
		await waitFor(() => expect(t.publicationLookups()).toBe(1));
		expect(await screen.findByRole('button', { name: 'Make public' })).toBeEnabled();
		expect(screen.queryByRole('button', { name: 'Reload settings' })).not.toBeInTheDocument();
	});

	it('does not look up a publication for a labeled notebook', async () => {
		const t = setup({ labeled: true, publicationFails: true });
		expect(
			await screen.findByText(/Public access is unavailable while this project or notebook/),
		).toBeInTheDocument();
		expect(t.publicationLookups()).toBe(0);
		expect(screen.queryByRole('button', { name: 'Reload publication' })).not.toBeInTheDocument();
	});

	it.each([
		['retries teardown for its own publication', true],
		['does not replace a newer publication on retry', false],
	])('%s', async (_, stillActive) => {
		const user = setupUser();
		const t = setup({ teardownIncomplete: true });
		expect(await screen.findByText(/Not published yet/)).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Make public' }));
		await screen.findByRole('checkbox', { name: 'helpers.py' });
		await user.click(screen.getByRole('button', { name: 'Publish' }));
		await screen.findByText(/Some running sessions are still stopping/);

		t.state.publication = {
			...published,
			version_id: 'ver_2',
			files: [
				{ path: 'notebook.py', sha256: hash('e'), size_bytes: 4 },
				{
					path: stillActive ? 'helpers.py' : 'other.csv',
					sha256: stillActive ? hash('a') : hash('o'),
					size_bytes: 4,
				},
			],
		};
		await user.click(screen.getByRole('button', { name: 'Try again' }));
		await waitFor(() => expect(t.publicationLookups()).toBeGreaterThan(0));
		await waitFor(() => expect(t.posts).toHaveLength(stillActive ? 2 : 1));
		if (!stillActive)
			await waitFor(() =>
				expect(screen.queryByText(/Some running sessions are still stopping/)).toBeNull(),
			);
	});

	it('starts a republish from the files the active publication serves', async () => {
		const user = setupUser();
		setup({
			publication: {
				...published,
				files: [...published.files, { path: 'data.csv', sha256: hash('d'), size_bytes: 4 }],
			},
			links: [{ ...saved, access: { mode: 'public' } }],
		});
		await user.click(await screen.findByRole('button', { name: 'Publish latest' }));
		expect(await screen.findByRole('checkbox', { name: 'data.csv' })).toBeChecked();
		expect(screen.getByRole('checkbox', { name: 'helpers.py' })).toBeChecked();
		expect(screen.getByRole('checkbox', { name: 'other.csv' })).not.toBeChecked();
	});

	it('shows what a republish changes and follows the selection', async () => {
		const user = setupUser();
		setup({
			publication: {
				...published,
				files: [
					{ path: 'notebook.py', sha256: hash('0'), size_bytes: 4 },
					{ path: 'pyproject.toml', sha256: hash('f'), size_bytes: 4 },
					{ path: 'data.csv', sha256: hash('d'), size_bytes: 4 },
					{ path: 'gone.csv', sha256: hash('9'), size_bytes: 4 },
				],
			},
			links: [{ ...saved, access: { mode: 'public' } }],
		});
		await user.click(await screen.findByRole('button', { name: 'Publish latest' }));
		const data = await screen.findByRole('checkbox', { name: 'data.csv' });
		const removed = () => screen.getByRole('list', { name: 'No longer published' });
		expect(
			screen.getByText('Since the last publish: 1 new, 1 changed, 1 removed.'),
		).toBeInTheDocument();
		expect(screen.getByText('4 files, 16 B')).toBeInTheDocument();
		expect(screen.getByRole('checkbox', { name: 'helpers.py' })).toHaveAccessibleDescription(
			'New 4 B',
		);
		expect(data).toHaveAccessibleDescription('4 B');
		expect(screen.getByRole('checkbox', { name: 'other.csv' })).toHaveAccessibleDescription('4 B');
		expect(removed()).toHaveTextContent('gone.csvNo longer available');

		await user.click(data);
		expect(
			screen.getByText('Since the last publish: 1 new, 1 changed, 2 removed.'),
		).toBeInTheDocument();
		expect(removed()).toHaveTextContent('data.csvUnchecked');
		expect(screen.getByText('3 files, 12 B')).toBeInTheDocument();
	});

	it('makes no comparison before the first publish', async () => {
		const user = setupUser();
		setup();
		await screen.findByText(/Not published yet/);
		await user.click(screen.getByRole('button', { name: 'Make public' }));
		expect(await screen.findByRole('checkbox', { name: 'helpers.py' })).toHaveAccessibleDescription(
			'4 B',
		);
		expect(screen.queryByText(/the last publish/)).not.toBeInTheDocument();
	});

	it.each([false, true])(
		'mentions other visitors when making a link public only if there are some: %s',
		async (otherPublic) => {
			const user = setupUser();
			const other = { ...saved, slug: 'other', registration_id: '01ARZ3NDEKTSV4RRFFQ69G5FAY' };
			setup({
				publication: published,
				links: [saved, ...(otherPublic ? [{ ...other, access: { mode: 'public' } }] : [])],
			});
			const makePublic = await screen.findByRole('button', { name: 'Make public' });
			await waitFor(() => expect(makePublic).toBeEnabled());
			await user.click(makePublic);
			const confirm = await screen.findByRole('dialog', { name: 'Make app link public?' });
			expect(confirm.textContent.includes('other public links must reopen')).toBe(otherPublic);
		},
	);

	it('does not claim visitors exist while no link is public', async () => {
		const user = setupUser();
		setup({ publication: published });
		expect(await screen.findByText(/No link is public right now/)).toBeInTheDocument();
		expect(screen.queryByText(/Public links serve the version/)).not.toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Publish latest' }));
		await screen.findByRole('checkbox', { name: 'helpers.py' });
		expect(screen.queryByText(/disconnects current visitors/)).not.toBeInTheDocument();
	});

	it('offers a republish review when the published version is current', async () => {
		const user = setupUser();
		setup({
			publication: { ...published, version_id: 'ver_2' },
			links: [{ ...saved, access: { mode: 'public' } }],
		});
		await user.click(await screen.findByRole('button', { name: 'Review and republish' }));
		expect(await screen.findByRole('checkbox', { name: 'helpers.py' })).toBeChecked();
		expect(screen.queryByRole('button', { name: 'Publish latest' })).not.toBeInTheDocument();
	});

	it('keeps the live revision of an approved subset and leaves new integrations unchecked', async () => {
		const user = setupUser();
		const rotated = { ...integration, revision: 'rev2' };
		const extra = { ...integration, id: 'other', name: 'other' };
		const t = setup({ publication: published, integrations: [rotated, extra], blocked: true });
		await user.click(await screen.findByRole('button', { name: 'Publish latest' }));
		expect(await screen.findByRole('checkbox', { name: /analytics/ })).toBeChecked();
		expect(screen.getByRole('checkbox', { name: /other \(postgres\)/ })).not.toBeChecked();
		expect(screen.getByText(/Changed or removed: analytics/)).toBeVisible();
		await user.click(screen.getByRole('button', { name: 'Publish' }));
		await waitFor(() => expect(t.posts[0]).toMatchObject({ approved_integrations: [rotated] }));
	});

	it('requires explicit removal of approvals when the deployment gate is closed', async () => {
		const user = setupUser();
		const t = setup({
			publication: published,
			allowIntegrations: false,
			integrations: [],
			blocked: true,
		});
		await user.click(await screen.findByRole('button', { name: 'Publish latest' }));
		const remove = await screen.findByRole('checkbox', {
			name: /Remove all integration approvals/,
		});
		const publish = screen.getByRole('button', { name: 'Publish' });
		expect(publish).toBeDisabled();
		await user.click(remove);
		await user.click(publish);
		await waitFor(() => expect(t.posts[0]).toMatchObject({ approved_integrations: [] }));
	});
	it('offers to publish a newer version and warns about integrations and visitors', async () => {
		const user = setupUser();
		setup({
			publication: published,
			links: [{ ...saved, access: { mode: 'public', allow_project_integrations: true } }],
		});
		expect(await screen.findByText(/at commit abcdef1, with 1 file/)).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Publish latest' }));

		await screen.findByRole('checkbox', { name: 'helpers.py' });
		expect(screen.getByText(/approved queries run with the project’s integration/)).toBeVisible();
		expect(screen.getByText(/disconnects current visitors/)).toHaveTextContent(
			'keeps working until its sandbox stops',
		);
	});

	it('blocks republishing a damaged publication without offering a reload', async () => {
		const user = setupUser();
		setup({ publication: published, damaged: true });
		await user.click(await screen.findByRole('button', { name: 'Publish latest' }));
		await screen.findByRole('checkbox', { name: 'data.csv' });
		const publish = screen.getByRole('button', { name: 'Publish' });
		await user.click(publish);
		expect(await screen.findByText(/requires operator repair/)).toBeVisible();
		expect(screen.queryByRole('button', { name: 'Reload review' })).not.toBeInTheDocument();
		expect(publish).toBeDisabled();
	});

	it('keeps focus in the same dialog and preserves choices while reloading the same review', async () => {
		const user = setupUser();
		const t = setup({ publication: published, drift: true });
		await user.click(await screen.findByRole('button', { name: 'Publish latest' }));
		const dialog = await screen.findByRole('dialog', { name: 'Review public publication' });
		await user.click(await screen.findByRole('checkbox', { name: 'data.csv' }));
		await user.click(screen.getByRole('checkbox', { name: 'analytics (postgres)' }));
		await user.click(screen.getByRole('button', { name: 'Publish' }));
		const pending = deferred<Response>();
		t.state.preview = pending.promise;
		await user.click(await screen.findByRole('button', { name: 'Reload review' }));
		await screen.findByText(/Loading files and integrations/);
		expect(dialog).toBeInTheDocument();
		expect(document.activeElement?.closest('[role="dialog"]')).toBe(dialog);
		pending.resolve(ok({ ...previewFor(hash('b')), publication: published }));
		expect(await screen.findByRole('checkbox', { name: 'data.csv' })).toBeChecked();
		expect(screen.getByRole('checkbox', { name: 'analytics (postgres)' })).not.toBeChecked();
		expect(dialog).toBeInTheDocument();
		expect(document.activeElement?.closest('[role="dialog"]')).toBe(dialog);
	});

	it.each([
		{ revision: 'rev2', checked: false },
		{ revision: 'rev1', checked: true },
	])('reloads a manual approval of rev1 against $revision', async ({ revision, checked }) => {
		const user = setupUser();
		const t = setup({ drift: true });
		await screen.findByText(/Not published yet/);
		await user.click(await screen.findByRole('button', { name: 'Make public' }));
		const analytics = { name: 'analytics (postgres)' };
		await user.click(await screen.findByRole('checkbox', analytics));
		await user.click(screen.getByRole('button', { name: 'Publish' }));
		t.state.preview = Promise.resolve(
			ok({
				...previewFor(hash('a')),
				integrations: [{ ...integration, revision }],
			}),
		);
		await user.click(await screen.findByRole('button', { name: 'Reload review' }));
		expect(await screen.findByRole('checkbox', analytics)).toHaveProperty('checked', checked);
		await user.click(screen.getByRole('button', { name: 'Publish' }));
		await waitFor(() =>
			expect(t.posts[1]).toMatchObject({
				approved_integrations: checked ? [integration] : [],
			}),
		);
	});

	it('drops a deleted file from the selection count on reload', async () => {
		const user = setupUser();
		const t = setup({ drift: true });
		await screen.findByText(/Not published yet/);
		await user.click(await screen.findByRole('button', { name: 'Make public' }));
		await user.click(await screen.findByRole('checkbox', { name: 'data.csv' }));
		await user.click(screen.getByRole('button', { name: 'Publish' }));
		t.state.preview = Promise.resolve(
			ok({
				...previewFor(hash('a')),
				files: [file('helpers.py', hash('a'), true)],
			}),
		);
		await user.click(await screen.findByRole('button', { name: 'Reload review' }));
		const selectAll = await screen.findByRole('button', { name: 'Select all' });
		expect(screen.getByText('1 of 1 selected')).toBeVisible();
		expect(selectAll).toBeDisabled();
	});

	it('reloads the review after a file changed', async () => {
		const user = setupUser();
		const t = setup({ publication: published, drift: true });
		await user.click(await screen.findByRole('button', { name: 'Publish latest' }));
		await screen.findByRole('checkbox', { name: 'helpers.py' });
		await user.click(screen.getByRole('button', { name: 'Publish' }));

		expect(await screen.findByRole('alert')).toHaveTextContent('helpers.py changed');
		expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
		await user.click(screen.getByRole('button', { name: 'Reload review' }));
		await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
		await screen.findByRole('checkbox', { name: 'helpers.py' });
		await user.click(screen.getByRole('button', { name: 'Publish' }));

		await waitFor(() => expect(t.posts).toHaveLength(2));
		expect(t.previews()).toBe(2);
		expect(t.posts[1]).toEqual({
			expected_publication_id: published.publication_id,
			approved_integrations: [integration],
			version_id: 'ver_2',
			files: [{ path: 'helpers.py', sha256: hash('b') }],
		});
	});
});
