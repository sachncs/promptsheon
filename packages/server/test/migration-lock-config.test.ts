import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { DEFAULT_MIGRATION_LOCK_TIMEOUT_MS, schemaVersion, type AppConfig } from '@promptsheon/shared';
import { loadConfig } from '../src/config/env.js';
import { validateConfig } from '../src/config/validate.js';
import { migrationOptionsFromConfig, runMigrations } from '../src/db/index.js';

/** A configuration `validateConfig` accepts, varying only the migration lock wait. */
function configWith(migrationLockTimeoutMs: number): AppConfig {
  return {
    server: {
      port: 8080, host: '127.0.0.1', dbPath: 'test.db', casPath: '.test-cas', frontendPath: './frontend/dist', corsOrigin: '',
      logLevel: 'info', nodeEnv: 'test', fipsMode: false, migrationLockTimeoutMs,
    },
    llm: { defaultProvider: 'anthropic', defaultModel: 'claude-haiku-5-5', apiKeyEnvVar: 'ANTHROPIC_API_KEY', maxRetries: 0, timeoutMs: 1_000 },
    auth: { enabled: false, jwtSecret: '' },
    selfEvolve: { enabled: false, defaultCooldownSec: 900, maxConcurrent: 1 },
  };
}

describe('PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('defaults to a two-minute wait', () => {
    vi.stubEnv('PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS', '');
    const config = loadConfig();
    expect(config.server.migrationLockTimeoutMs).toBe(120_000);
    expect(DEFAULT_MIGRATION_LOCK_TIMEOUT_MS).toBe(120_000);
    expect(migrationOptionsFromConfig(config)).toEqual({ lockTimeoutMs: 120_000 });
  });

  it('reads the wait from the environment', () => {
    vi.stubEnv('PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS', '45000');
    const config = loadConfig();
    expect(config.server.migrationLockTimeoutMs).toBe(45_000);
    expect(migrationOptionsFromConfig(config)).toEqual({ lockTimeoutMs: 45_000 });
  });

  it('refuses a value that is not an integer when loading', () => {
    vi.stubEnv('PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS', '2m');
    expect(() => loadConfig()).toThrow('PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS');
  });

  it('accepts 0 to an hour and refuses anything else', () => {
    expect(() => validateConfig(configWith(0))).not.toThrow();
    expect(() => validateConfig(configWith(3_600_000))).not.toThrow();
    expect(() => validateConfig(configWith(-1))).toThrow('PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS');
    expect(() => validateConfig(configWith(3_600_001))).toThrow('PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS');
    expect(() => validateConfig(configWith(1.5))).toThrow('PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS');
  });

  it('leaves the default to runMigrations when a hand-built configuration sets no wait', () => {
    const { migrationLockTimeoutMs: _unset, ...server } = configWith(0).server;
    expect(migrationOptionsFromConfig({ server })).toEqual({});
  });
});

describe('a configured migration lock wait', () => {
  let directory: string | undefined;

  afterEach(() => {
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it('is the wait migrations give another process\'s lock before the boot stops', async () => {
    directory = mkdtempSync(join(tmpdir(), 'promptsheon-migration-lock-config-'));
    const dbPath = join(directory, 'locked.db');
    const holder = new Database(dbPath);
    const migrating = new Database(dbPath);
    try {
      holder.pragma('journal_mode = WAL');
      holder.exec('BEGIN EXCLUSIVE');
      const lockTimeoutMs = 300;
      const started = performance.now();
      // With the two-minute default this would outlast the test's timeout.
      await expect(runMigrations(migrating, migrationOptionsFromConfig(configWith(lockTimeoutMs)))).rejects.toMatchObject({ code: 'SQLITE_BUSY' });
      const waitedMs = performance.now() - started;
      expect(waitedMs).toBeGreaterThanOrEqual(lockTimeoutMs - 50);
      expect(waitedMs).toBeLessThan(5_000);
      holder.exec('ROLLBACK');
      expect(schemaVersion(holder)).toBe(0);
    } finally {
      if (holder.inTransaction) holder.exec('ROLLBACK');
      migrating.close();
      holder.close();
    }
  }, 15_000);
});
