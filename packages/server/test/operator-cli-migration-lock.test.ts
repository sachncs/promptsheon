import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { schemaVersion } from '@promptsheon/shared';
import { openMigratedDatabase } from '../src/db/index.js';
import { openReplicationTarget } from '../src/replication/open-target.js';

const VARIABLE = 'PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS';
/** The tsx loader by absolute URL, so a child can run from a directory with no node_modules. */
const TSX_LOADER = pathToFileURL(join(dirname(createRequire(import.meta.url).resolve('tsx/package.json')), 'dist/loader.mjs')).href;
const FIREWALL_CLI = fileURLToPath(new URL('../src/firewall/cli.ts', import.meta.url));
const RESTORE_DRILL_CLI = fileURLToPath(new URL('../src/db/restore-drill-cli.ts', import.meta.url));
/** A lock wait far below the two-minute default, so a tool that ignored it would outlast the test. */
const SHORT_LOCK_WAIT_MS = 300;
/** Generous bound on a child's start-up plus the short lock wait. */
const CHILD_DEADLINE_MS = 20_000;

interface ChildResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Runs an operator CLI in its own process with only `env` set (plus PATH), so neither the
 * developer's environment nor a model key can reach it. It runs in `cwd`, a fresh temporary
 * directory, because the CLIs load `.env` from their working directory. Killed at the deadline.
 */
function runCli(script: string, cwd: string, env: Record<string, string>): Promise<ChildResult> {
  const child = spawn(process.execPath, ['--import', TSX_LOADER, script], {
    cwd,
    env: { PATH: process.env['PATH'] ?? '', NODE_ENV: 'test', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const deadline = setTimeout(() => child.kill('SIGKILL'), CHILD_DEADLINE_MS);
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => {
      clearTimeout(deadline);
      resolve({ code, stdout, stderr });
    });
  });
}

describe('operator CLIs that migrate a database', () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'promptsheon-operator-cli-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(directory, { recursive: true, force: true });
  });

  /** Opens `path` in WAL mode and holds its write lock until the returned function is called. */
  function holdWriteLock(path: string): () => void {
    const holder = new Database(path);
    holder.pragma('journal_mode = WAL');
    holder.exec('BEGIN EXCLUSIVE');
    return () => {
      if (holder.inTransaction) holder.exec('ROLLBACK');
      holder.close();
    };
  }

  describe('openMigratedDatabase', () => {
    it('migrates the file and enforces foreign keys', async () => {
      const db = await openMigratedDatabase(join(directory, 'fresh.db'), { lockTimeoutMs: 1_000 });
      try {
        expect(schemaVersion(db)).toBeGreaterThan(0);
        expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
      } finally {
        db.close();
      }
    });

    it('waits the given lock wait, then closes the connection it opened', async () => {
      const path = join(directory, 'held.db');
      const release = holdWriteLock(path);
      try {
        const close = vi.spyOn(Database.prototype, 'close');
        const started = performance.now();
        await expect(openMigratedDatabase(path, { lockTimeoutMs: SHORT_LOCK_WAIT_MS })).rejects.toMatchObject({ code: 'SQLITE_BUSY' });
        const waitedMs = performance.now() - started;
        expect(waitedMs).toBeGreaterThanOrEqual(SHORT_LOCK_WAIT_MS - 50);
        expect(waitedMs).toBeLessThan(5_000);
        expect(close).toHaveBeenCalledTimes(1);
      } finally {
        release();
      }
    }, 15_000);
  });

  describe('replication FileTarget', () => {
    it('closes the replica connection on close, and a second close does nothing', async () => {
      const close = vi.spyOn(Database.prototype, 'close');
      const target = await openReplicationTarget(`file:${join(directory, 'replica.db')}`, { ingestToken: '', lockTimeoutMs: 1_000, production: false });
      expect(close).not.toHaveBeenCalled();
      await target.close();
      expect(close).toHaveBeenCalledTimes(1);
      const replica = close.mock.contexts[0] as Database.Database;
      expect(replica.open).toBe(false);
      await target.close();
      expect(close).toHaveBeenCalledTimes(1);
    });
  });

  describe('firewall sidecar', () => {
    const firewallEnv = (dbPath: string, extra: Record<string, string> = {}): Record<string, string> => ({
      PROMPTSHEON_FIREWALL_UPSTREAM_URL: 'http://127.0.0.1:9',
      PROMPTSHEON_FIREWALL_DB_PATH: dbPath,
      PROMPTSHEON_FIREWALL_PORT: '19090',
      ...extra,
    });

    it.each(['2m', '-1', '3600001'])('refuses a lock wait of %s, naming the variable, before creating the database', async (raw) => {
      const dbPath = join(directory, 'firewall.db');
      const result = await runCli(FIREWALL_CLI, directory, firewallEnv(dbPath, { [VARIABLE]: raw }));
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(VARIABLE);
      expect(existsSync(dbPath)).toBe(false);
    }, CHILD_DEADLINE_MS + 5_000);

    it.each(['abc', '9090x', '70000'])('refuses a port of %s instead of falling back to the default', async (raw) => {
      const dbPath = join(directory, 'firewall.db');
      const result = await runCli(FIREWALL_CLI, directory, firewallEnv(dbPath, { PROMPTSHEON_FIREWALL_PORT: raw }));
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('PROMPTSHEON_FIREWALL_PORT');
      expect(existsSync(dbPath)).toBe(false);
    }, CHILD_DEADLINE_MS + 5_000);

    it('waits the configured lock wait for a database another process holds, not the default', async () => {
      const dbPath = join(directory, 'firewall.db');
      const release = holdWriteLock(dbPath);
      try {
        const started = performance.now();
        const result = await runCli(FIREWALL_CLI, directory, firewallEnv(dbPath, { [VARIABLE]: String(SHORT_LOCK_WAIT_MS) }));
        // With the two-minute default the child is killed at the deadline and exits with no code.
        expect(result.code).toBe(1);
        expect(result.stderr).toContain('SQLITE_BUSY');
        expect(performance.now() - started).toBeLessThan(CHILD_DEADLINE_MS);
      } finally {
        release();
      }
    }, CHILD_DEADLINE_MS + 5_000);
  });

  describe('restore drill', () => {
    it.each(['2m', '3600001'])('refuses a lock wait of %s, naming the variable, before creating its directory', async (raw) => {
      const drillDir = join(directory, 'drill');
      const result = await runCli(RESTORE_DRILL_CLI, directory, { PROMPTSHEON_DRILL_DIR: drillDir, PROMPTSHEON_DRILL_TRACES: '1', [VARIABLE]: raw });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(VARIABLE);
      expect(existsSync(drillDir)).toBe(false);
    }, CHILD_DEADLINE_MS + 5_000);

    it('still backs up and restores a whole database under a configured lock wait', async () => {
      const drillDir = join(directory, 'drill');
      const result = await runCli(RESTORE_DRILL_CLI, directory, { PROMPTSHEON_DRILL_DIR: drillDir, PROMPTSHEON_DRILL_TRACES: '3', [VARIABLE]: '1000' });
      expect(result.code, result.stderr).toBe(0);
      const report = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '') as { traces: number; mismatchedTables: string[]; auditChainValid: boolean; migrations: number };
      expect(report).toMatchObject({ traces: 3, mismatchedTables: [], auditChainValid: true });
      expect(report.migrations).toBeGreaterThan(0);
    }, CHILD_DEADLINE_MS + 5_000);
  });
});
