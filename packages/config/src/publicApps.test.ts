import { createFromEnv } from './index';
import { describe, expect, it } from 'vitest';
import { ConfigError } from './errors';
import { parsePublicAppsConfig } from './publicApps';

const SECRET = 'a-very-long-public-apps-signing-secret-32+';

describe('parsePublicAppsConfig', () => {
	it('defaults to disabled when unset or off', () => {
		expect(
			parsePublicAppsConfig({}, { authBackend: 'oidc', exposureMode: 'subdomain' }),
		).toBeUndefined();
		expect(
			parsePublicAppsConfig(
				{ MARIMOHUB_PUBLIC_APP_LINKS: 'off' },
				{ authBackend: 'oidc', exposureMode: 'subdomain' },
			),
		).toBeUndefined();
	});

	it('parses bounded defaults and falls back to MARIMOHUB_AUTH_SESSION_SECRET', () => {
		const cfg = parsePublicAppsConfig(
			{
				MARIMOHUB_PUBLIC_APP_LINKS: 'on',
				MARIMOHUB_AUTH_SESSION_SECRET: SECRET,
			},
			{ authBackend: 'oidc', exposureMode: 'subdomain' },
		);
		expect(cfg).toBeDefined();
		expect(cfg!.signingSecret).toBe(SECRET);
		expect(cfg!.allowProjectIntegrations).toBe(false);
		expect(cfg!.maxConcurrentSessions).toBe(10);
		expect(cfg).toMatchObject({
			maxSessionsPerClient: 4,
			maxSessionsPerClientPerNotebook: 2,
			coldStartsPerClientPerMinute: 4,
			maxConcurrentStarts: 32,
			poolPolicy: { initialLeaseMs: 60_000 },
		});
		expect(cfg!.poolPolicy.maxSessionsPerVersion).toBe(2);
		expect(cfg!.poolPolicy.maxVisitsPerSession).toBe(25);
		expect(cfg!.idleTimeoutMs).toBe(300_000);
		expect(cfg!.maxLifetimeMs).toBe(1_800_000);
		expect(cfg!.poolPolicy.admissionWindowMs).toBe(1_500_000);
		expect(cfg!.visitTokenTtlSeconds).toBe(600);
	});

	it('enables project integration opt-in when configured', () => {
		const cfg = parsePublicAppsConfig(
			{
				MARIMOHUB_PUBLIC_APP_LINKS: 'on',
				MARIMOHUB_PUBLIC_APPS_ALLOW_INTEGRATIONS: 'on',
				MARIMOHUB_PUBLIC_APPS_SECRET: SECRET,
			},
			{ authBackend: 'oidc', exposureMode: 'subdomain' },
		);
		expect(cfg?.allowProjectIntegrations).toBe(true);
	});

	it('refuses missing/short signing secret and unlimited (0) caps', () => {
		expect(() =>
			parsePublicAppsConfig(
				{ MARIMOHUB_PUBLIC_APP_LINKS: 'on' },
				{ authBackend: 'oidc', exposureMode: 'subdomain' },
			),
		).toThrow(ConfigError);
		expect(() =>
			parsePublicAppsConfig(
				{
					MARIMOHUB_PUBLIC_APP_LINKS: 'on',
					MARIMOHUB_PUBLIC_APPS_SECRET: SECRET,
					MARIMOHUB_PUBLIC_APPS_MAX_CONCURRENT_SESSIONS: '0',
				},
				{ authBackend: 'oidc', exposureMode: 'subdomain' },
			),
		).toThrow(ConfigError);
	});

	it('refuses proxy exposure with public links on and allows it with them off', () => {
		for (const authBackend of ['oidc', 'proxy-header', 'cloudflare-access']) {
			const context = { authBackend, exposureMode: 'proxy' } as const;
			expect(() =>
				parsePublicAppsConfig(
					{
						MARIMOHUB_PUBLIC_APP_LINKS: 'on',
						MARIMOHUB_PUBLIC_APPS_SECRET: SECRET,
						MARIMOHUB_PUBLIC_APPS_EDGE_BYPASS_ACK: 'true',
					},
					context,
				),
			).toThrow(/MARIMOHUB_SANDBOX_EXPOSURE=proxy/);
			expect(parsePublicAppsConfig({ MARIMOHUB_PUBLIC_APP_LINKS: 'off' }, context)).toBeUndefined();
		}
	});

	it('requires the edge bypass acknowledgement with ingress auth', () => {
		for (const authBackend of ['proxy-header', 'cloudflare-access']) {
			expect(() =>
				parsePublicAppsConfig(
					{
						MARIMOHUB_PUBLIC_APP_LINKS: 'on',
						MARIMOHUB_PUBLIC_APPS_SECRET: SECRET,
					},
					{ authBackend, exposureMode: 'subdomain' },
				),
			).toThrow(ConfigError);

			expect(
				parsePublicAppsConfig(
					{
						MARIMOHUB_PUBLIC_APP_LINKS: 'on',
						MARIMOHUB_PUBLIC_APPS_SECRET: SECRET,
						MARIMOHUB_PUBLIC_APPS_EDGE_BYPASS_ACK: 'true',
					},
					{ authBackend, exposureMode: 'subdomain' },
				),
			).toBeDefined();
		}
	});
});

describe('public app startup', () => {
	const env = {
		MARIMOHUB_STORAGE_BACKEND: 'memory',
		MARIMOHUB_ALLOW_EPHEMERAL_STORAGE: 'true',
		MARIMOHUB_AUTH_BACKEND: 'dev',
		MARIMOHUB_COMPUTE_BACKEND: 'modal',
		MARIMOHUB_COMPUTE_IMAGE: 'ghcr.io/acme/marimo:latest',
		MARIMOHUB_COMPUTE_MODAL_TOKEN_ID: 'token-id',
		MARIMOHUB_COMPUTE_MODAL_TOKEN_SECRET: 'token-secret',
		MARIMOHUB_PUBLIC_APP_LINKS: 'on',
		MARIMOHUB_PUBLIC_APPS_ALLOW_INTEGRATIONS: 'on',
		MARIMOHUB_PUBLIC_APPS_SECRET: SECRET,
		MARIMOHUB_SANDBOX_EXPOSURE: 'subdomain',
		MARIMOHUB_SANDBOX_AUTH: 'off',
	};
	it('supports Modal subdomains with integrations and sandbox auth off', () => {
		const deps = createFromEnv(env);
		expect(deps.publicApps?.allowProjectIntegrations).toBe(true);
		expect(deps.sandbox.auth).toBe('off');
		expect(deps.sandbox.exposure?.mode).toBe('subdomain');
	});
	it('rejects compute without public isolation', () => {
		expect(() => createFromEnv({ ...env, MARIMOHUB_COMPUTE_BACKEND: 'none' })).toThrow(
			expect.objectContaining({
				name: 'ConfigError',
				message: expect.stringContaining('public app isolation'),
			}),
		);
	});
});
