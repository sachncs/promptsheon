import { describe, it, expect, afterEach, vi } from 'vitest';
import type { AppConfig } from '@promptsheon/shared';
import { loadConfig } from '../src/config/env.js';
import { validateConfig } from '../src/config/validate.js';

const TOKEN = 'r'.repeat(32);

/** A configuration `validateConfig` accepts in every environment, so each test varies one thing. */
function configFor(nodeEnv: string, auditReplica?: AppConfig['auditReplica']): AppConfig {
  return {
    server: {
      port: 8080,
      host: '127.0.0.1',
      dbPath: 'test.db',
      casPath: '.test-cas',
      frontendPath: './frontend/dist',
      corsOrigin: 'https://app.example.com',
      logLevel: 'info',
      nodeEnv,
      fipsMode: false,
      allowPrivateNetworks: false,
    },
    llm: {
      defaultProvider: 'anthropic',
      defaultModel: 'claude-haiku-5-5',
      apiKeyEnvVar: 'ANTHROPIC_API_KEY',
      maxRetries: 5,
      timeoutMs: 120000,
    },
    auth: { enabled: true, jwtSecret: 'j'.repeat(32) },
    selfEvolve: { enabled: false, defaultCooldownSec: 900, maxConcurrent: 3 },
    ...(auditReplica === undefined ? {} : { auditReplica }),
  };
}

describe('loadConfig audit replica settings', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is not a replica and has no token by default', () => {
    vi.stubEnv('PROMPTSHEON_AUDIT_REPLICA', '');
    vi.stubEnv('PROMPTSHEON_AUDIT_REPLICA_INGEST_TOKEN', '');
    expect(loadConfig().auditReplica).toEqual({ enabled: false });
  });

  it('reads replica mode and the ingest token', () => {
    vi.stubEnv('PROMPTSHEON_AUDIT_REPLICA', 'true');
    vi.stubEnv('PROMPTSHEON_AUDIT_REPLICA_INGEST_TOKEN', TOKEN);
    expect(loadConfig().auditReplica).toEqual({ enabled: true, ingestToken: TOKEN });
  });

  it('rejects a malformed replica flag', () => {
    vi.stubEnv('PROMPTSHEON_AUDIT_REPLICA', 'sometimes');
    expect(() => loadConfig()).toThrow('PROMPTSHEON_AUDIT_REPLICA must be a boolean');
  });
});

describe('validateConfig audit replica settings', () => {
  it('accepts a primary with no replica settings', () => {
    expect(() => validateConfig(configFor('production'))).not.toThrow();
    expect(() => validateConfig(configFor('production', { enabled: false }))).not.toThrow();
  });

  it('accepts a replica with a long enough token', () => {
    expect(() => validateConfig(configFor('production', { enabled: true, ingestToken: TOKEN }))).not.toThrow();
  });

  it('refuses to boot a production replica without an ingest token', () => {
    expect(() => validateConfig(configFor('production', { enabled: true })))
      .toThrow('PROMPTSHEON_AUDIT_REPLICA_INGEST_TOKEN is required');
  });

  it('allows a development replica without a token, which then serves no ingest route', () => {
    expect(() => validateConfig(configFor('development', { enabled: true }))).not.toThrow();
  });

  it('rejects a short ingest token', () => {
    expect(() => validateConfig(configFor('development', { enabled: true, ingestToken: 'short' })))
      .toThrow('at least 32 characters');
  });

  it('rejects an ingest token on a server that is not a replica', () => {
    expect(() => validateConfig(configFor('development', { enabled: false, ingestToken: TOKEN })))
      .toThrow('PROMPTSHEON_AUDIT_REPLICA');
  });
});

describe('metrics token settings', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('loads the metrics token from the environment, and leaves metrics off without one', () => {
    vi.stubEnv('PROMPTSHEON_METRICS_TOKEN', '');
    expect(loadConfig().metrics).toBeUndefined();
    vi.stubEnv('PROMPTSHEON_METRICS_TOKEN', 'k'.repeat(32));
    expect(loadConfig().metrics).toEqual({ token: 'k'.repeat(32) });
  });

  it('refuses a metrics token shorter than a secret must be, in every environment', () => {
    for (const nodeEnv of ['development', 'production']) {
      expect(() => validateConfig({ ...configFor(nodeEnv), metrics: { token: 'short' } })).toThrow('PROMPTSHEON_METRICS_TOKEN must be at least 32 characters');
      expect(() => validateConfig({ ...configFor(nodeEnv), metrics: { token: 'k'.repeat(32) } })).not.toThrow();
    }
  });
});
