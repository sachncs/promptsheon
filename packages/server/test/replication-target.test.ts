import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { DEFAULT_MIGRATION_LOCK_TIMEOUT_MS, schemaVersion } from '@promptsheon/shared';
import { loadConfig, migrationLockTimeoutFromEnv } from '../src/config/env.js';
import { openReplicationTarget } from '../src/replication/open-target.js';

const VARIABLE = 'PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS';

describe('migrationLockTimeoutFromEnv', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('defaults to the server default when unset', () => {
    vi.stubEnv(VARIABLE, '');
    expect(migrationLockTimeoutFromEnv()).toBe(DEFAULT_MIGRATION_LOCK_TIMEOUT_MS);
  });

  it('reads the same value the server configuration reads', () => {
    vi.stubEnv(VARIABLE, '45000');
    expect(migrationLockTimeoutFromEnv()).toBe(45_000);
    expect(loadConfig().server.migrationLockTimeoutMs).toBe(45_000);
  });

  it('accepts 0 and an hour', () => {
    vi.stubEnv(VARIABLE, '0');
    expect(migrationLockTimeoutFromEnv()).toBe(0);
    vi.stubEnv(VARIABLE, '3600000');
    expect(migrationLockTimeoutFromEnv()).toBe(3_600_000);
  });

  it.each(['2m', '1.5', '-1', '3600001'])('refuses %s, naming the variable', (raw) => {
    vi.stubEnv(VARIABLE, raw);
    expect(() => migrationLockTimeoutFromEnv()).toThrow(VARIABLE);
  });

  it('makes loading the server configuration refuse an out-of-range wait too', () => {
    vi.stubEnv(VARIABLE, '3600001');
    expect(() => loadConfig()).toThrow(VARIABLE);
  });
});

describe('openReplicationTarget', () => {
  let directory: string | undefined;

  afterEach(() => {
    vi.restoreAllMocks();
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  function replicaPath(): string {
    directory = mkdtempSync(join(tmpdir(), 'promptsheon-replication-target-'));
    return join(directory, 'replica.db');
  }

  it('migrates a file replica and starts it at row 0', async () => {
    const path = replicaPath();
    const target = await openReplicationTarget(`file:${path}`, { ingestToken: '', lockTimeoutMs: 1_000, production: false });
    await expect(target.lastRowid()).resolves.toBe(0);
    await target.close();
    const replica = new Database(path, { readonly: true });
    try {
      expect(schemaVersion(replica)).toBeGreaterThan(0);
    } finally {
      replica.close();
    }
  });

  it('waits the configured lock wait for a file replica another process holds, not the default', async () => {
    const path = replicaPath();
    const holder = new Database(path);
    try {
      holder.pragma('journal_mode = WAL');
      holder.exec('BEGIN EXCLUSIVE');
      const lockTimeoutMs = 300;
      const close = vi.spyOn(Database.prototype, 'close');
      const started = performance.now();
      // With the two-minute default this would outlast the test's timeout.
      await expect(openReplicationTarget(`file:${path}`, { ingestToken: '', lockTimeoutMs, production: false }))
        .rejects.toMatchObject({ code: 'SQLITE_BUSY' });
      const waitedMs = performance.now() - started;
      expect(waitedMs).toBeGreaterThanOrEqual(lockTimeoutMs - 50);
      expect(waitedMs).toBeLessThan(5_000);
      // The replica connection the failed migration opened is not left open.
      expect(close).toHaveBeenCalledTimes(1);
      holder.exec('ROLLBACK');
      expect(schemaVersion(holder)).toBe(0);
    } finally {
      if (holder.inTransaction) holder.exec('ROLLBACK');
      holder.close();
    }
  }, 15_000);

  it('refuses an HTTP replica without an ingest token', async () => {
    await expect(openReplicationTarget('https://replica.example.com', { ingestToken: '', lockTimeoutMs: 0, production: true }))
      .rejects.toThrow('PROMPTSHEON_AUDIT_REPLICA_INGEST_TOKEN');
  });

  it('refuses a spec that is neither a file nor an http(s) URL', async () => {
    await expect(openReplicationTarget('s3://bucket/replica', { ingestToken: 't', lockTimeoutMs: 0, production: false }))
      .rejects.toThrow('unrecognised target spec');
  });
});
