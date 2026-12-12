import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '@promptsheon/shared';
import { loadConfig } from '../src/config/env.js';
import { validateConfig } from '../src/config/validate.js';

/** A configuration `validateConfig` accepts, so each test varies the timing alone. */
function configWith(timing: Pick<AppConfig, 'execution'> & { dbBusyTimeoutMs?: number }): AppConfig {
  return {
    server: {
      port: 8080, host: '127.0.0.1', dbPath: 'test.db', casPath: '.test-cas', frontendPath: './frontend/dist', corsOrigin: '',
      logLevel: 'info', nodeEnv: 'test', fipsMode: false,
      ...(timing.dbBusyTimeoutMs === undefined ? {} : { dbBusyTimeoutMs: timing.dbBusyTimeoutMs }),
    },
    llm: { defaultProvider: 'anthropic', defaultModel: 'claude-haiku-5-5', apiKeyEnvVar: 'ANTHROPIC_API_KEY', maxRetries: 0, timeoutMs: 1_000 },
    auth: { enabled: false, jwtSecret: '' },
    selfEvolve: { enabled: false, defaultCooldownSec: 900, maxConcurrent: 1 },
    ...(timing.execution === undefined ? {} : { execution: timing.execution }),
  };
}

describe('job lease and database lock timing', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('defaults to a 30 s lease renewed every 10 s, and a 250 ms busy timeout', () => {
    vi.stubEnv('PROMPTSHEON_EXECUTION_LEASE_MS', '');
    vi.stubEnv('PROMPTSHEON_EXECUTION_HEARTBEAT_MS', '');
    vi.stubEnv('PROMPTSHEON_DB_BUSY_TIMEOUT_MS', '');
    const config = loadConfig();
    expect(config.execution).toEqual({ leaseMs: 30_000, heartbeatMs: 10_000 });
    expect(config.server.dbBusyTimeoutMs).toBe(250);
    expect(() => validateConfig(configWith({ execution: config.execution, dbBusyTimeoutMs: 250 }))).not.toThrow();
  });

  it('reads each from the environment', () => {
    vi.stubEnv('PROMPTSHEON_EXECUTION_LEASE_MS', '12000');
    vi.stubEnv('PROMPTSHEON_EXECUTION_HEARTBEAT_MS', '3000');
    vi.stubEnv('PROMPTSHEON_DB_BUSY_TIMEOUT_MS', '50');
    const config = loadConfig();
    expect(config.execution).toEqual({ leaseMs: 12_000, heartbeatMs: 3_000 });
    expect(config.server.dbBusyTimeoutMs).toBe(50);
  });

  it('renews a lease set on its own at a third of it, so setting the lease alone still starts', () => {
    vi.stubEnv('PROMPTSHEON_EXECUTION_LEASE_MS', '6000');
    vi.stubEnv('PROMPTSHEON_EXECUTION_HEARTBEAT_MS', '');
    const config = loadConfig();
    expect(config.execution).toEqual({ leaseMs: 6_000, heartbeatMs: 2_000 });
    expect(() => validateConfig(configWith({ execution: config.execution }))).not.toThrow();
  });

  it('rejects a lease shorter than a second', () => {
    expect(() => validateConfig(configWith({ execution: { leaseMs: 999, heartbeatMs: 100 } }))).toThrow('PROMPTSHEON_EXECUTION_LEASE_MS');
  });

  it('rejects a lease longer than ten minutes, which would leave a dead worker\'s job stranded that long', () => {
    expect(() => validateConfig(configWith({ execution: { leaseMs: 600_001, heartbeatMs: 10_000 } }))).toThrow('PROMPTSHEON_EXECUTION_LEASE_MS');
    expect(() => validateConfig(configWith({ execution: { leaseMs: 600_000, heartbeatMs: 10_000 } }))).not.toThrow();
  });

  it('rejects a heartbeat that would renew the lease less than twice before it lapses', () => {
    expect(() => validateConfig(configWith({ execution: { leaseMs: 10_000, heartbeatMs: 5_001 } }))).toThrow('PROMPTSHEON_EXECUTION_HEARTBEAT_MS');
    expect(() => validateConfig(configWith({ execution: { leaseMs: 10_000, heartbeatMs: 0 } }))).toThrow('PROMPTSHEON_EXECUTION_HEARTBEAT_MS');
    expect(() => validateConfig(configWith({ execution: { leaseMs: 10_000, heartbeatMs: 5_000 } }))).not.toThrow();
  });

  it('rejects a busy timeout below zero or above a minute', () => {
    expect(() => validateConfig(configWith({ dbBusyTimeoutMs: -1 }))).toThrow('PROMPTSHEON_DB_BUSY_TIMEOUT_MS');
    expect(() => validateConfig(configWith({ dbBusyTimeoutMs: 60_001 }))).toThrow('PROMPTSHEON_DB_BUSY_TIMEOUT_MS');
    expect(() => validateConfig(configWith({ dbBusyTimeoutMs: 0 }))).not.toThrow();
  });
});
