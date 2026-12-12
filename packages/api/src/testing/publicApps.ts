import { DEFAULT_APP_POOL_POLICY, Millis } from '@marimo-hub/core';
import type { PublicAppsConfig } from '../context';
const PUBLIC_SECRET = 'test-public-app-links-signing-secret-32-bytes!';
export function makePublicConfig(overrides: Partial<PublicAppsConfig> = {}): PublicAppsConfig {
	return {
		signingSecret: PUBLIC_SECRET,
		allowProjectIntegrations: false,
		maxConcurrentSessions: 5,
		maxSessionsPerClient: 4,
		maxSessionsPerClientPerNotebook: 2,
		coldStartsPerClientPerMinute: 4,
		maxConcurrentStarts: 32,
		poolPolicy: {
			...DEFAULT_APP_POOL_POLICY,
			initialLeaseMs: 60_000,
			maxSessionsPerVersion: 2,
			maxVisitsPerSession: 5,
			idleMs: Millis.of(300_000),
		},
		idleTimeoutMs: Millis.of(300_000),
		maxLifetimeMs: Millis.of(3_600_000),
		visitTokenTtlSeconds: 600,
		...overrides,
	};
}
