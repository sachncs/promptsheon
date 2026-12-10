import { describe, it, expect, afterEach, vi } from 'vitest';
import type { AppConfig } from '@promptsheon/shared';
import { loadConfig } from '../src/config/env.js';
import { validateConfig } from '../src/config/validate.js';

/** A configuration `validateConfig` accepts in every environment, so each test varies one thing. */
function configFor(nodeEnv: string, chaosEnabled: boolean): AppConfig {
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
      chaosEnabled,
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
  };
}

describe('chaos feature flag', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is off by default', () => {
    vi.stubEnv('PROMPTSHEON_CHAOS_ENABLED', '');
    expect(loadConfig().server.chaosEnabled).toBe(false);
  });

  it('is read from PROMPTSHEON_CHAOS_ENABLED', () => {
    vi.stubEnv('PROMPTSHEON_CHAOS_ENABLED', 'true');
    expect(loadConfig().server.chaosEnabled).toBe(true);
  });

  it('rejects a malformed flag', () => {
    vi.stubEnv('PROMPTSHEON_CHAOS_ENABLED', 'maybe');
    expect(() => loadConfig()).toThrow('PROMPTSHEON_CHAOS_ENABLED must be a boolean');
  });

  it('may be enabled outside production', () => {
    expect(() => validateConfig(configFor('development', true))).not.toThrow();
    expect(() => validateConfig(configFor('test', true))).not.toThrow();
  });

  it('refuses to boot production with chaos injection enabled', () => {
    expect(() => validateConfig(configFor('production', false))).not.toThrow();
    expect(() => validateConfig(configFor('production', true)))
      .toThrow('PROMPTSHEON_CHAOS_ENABLED must be disabled in production');
  });
});
