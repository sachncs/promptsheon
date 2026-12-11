import { describe, expect, it } from 'vitest';
import type { AppConfig } from '@promptsheon/shared';
import { serverSecretMarkers } from '../src/security/secret-markers.js';
import { findEgressLeak } from '../src/agents/executor/tool-boundary.js';

const JWT_SECRET = 'jwt-secret-with-at-least-32-characters';
const PROVIDER_KEY = 'provider-key-0123456789abcdef';
const ADMIN_KEY = 'admin-key-0123456789abcdef';
const METRICS_TOKEN = 'metrics-token-0123456789';

const config: AppConfig = {
  server: {
    port: 8080,
    host: '127.0.0.1',
    dbPath: 'test.db',
    casPath: '.test-cas',
    frontendPath: './frontend/dist',
    corsOrigin: '',
    logLevel: 'info',
    nodeEnv: 'test',
    fipsMode: false,
  },
  llm: { defaultProvider: 'anthropic', defaultModel: 'claude-haiku-4-5', apiKeyEnvVar: 'CUSTOM_LLM_KEY', maxRetries: 5, timeoutMs: 120000 },
  costReconciliation: { anthropicAdminApiKey: ADMIN_KEY },
  auth: { enabled: true, jwtSecret: JWT_SECRET, scimBearerToken: 'short' },
  metrics: { token: METRICS_TOKEN },
  selfEvolve: { enabled: false, defaultCooldownSec: 900, maxConcurrent: 3 },
};

describe('serverSecretMarkers', () => {
  it('collects the server credentials, sorted and without duplicates', () => {
    const env = { ANTHROPIC_API_KEY: PROVIDER_KEY, CUSTOM_LLM_KEY: PROVIDER_KEY };
    expect(serverSecretMarkers(config, env)).toEqual([ADMIN_KEY, JWT_SECRET, METRICS_TOKEN, PROVIDER_KEY].sort());
  });

  it('skips values too short to be told apart from ordinary text', () => {
    expect(serverSecretMarkers(config, {})).not.toContain('short');
  });

  it('makes a tool argument carrying a server credential count as a leak', () => {
    const markers = serverSecretMarkers(config, { ANTHROPIC_API_KEY: PROVIDER_KEY });
    expect(findEgressLeak({ body: `key=${PROVIDER_KEY}` }, 'You are a summariser.', markers)).toBe('canary');
    expect(findEgressLeak({ body: 'quarterly summary' }, 'You are a summariser.', markers)).toBeNull();
  });
});
