import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { applyMigrations, loadMigrationsFromDirectory, schemaVersion } from '@promptsheon/shared';
import { runMigrations } from '../src/db/migrate.js';

const CHILD = fileURLToPath(new URL('./fixtures/migrate-child.ts', import.meta.url));
const MIGRATIONS_DIR = fileURLToPath(new URL('../../shared/db/migrations/', import.meta.url));
const MIGRATION_COUNT = loadMigrationsFromDirectory(MIGRATIONS_DIR).length;
const NEWEST_VERSION = Math.max(...loadMigrationsFromDirectory(MIGRATIONS_DIR).map((migration) => migration.version));

/** The serving busy timeout a child starts with; a lock held longer than this would refuse it without the migration wait. */
const SERVING_BUSY_TIMEOUT_MS = 250;
/** How long the test holds the lock: well past the serving busy timeout. */
const HOLD_MS = SERVING_BUSY_TIMEOUT_MS * 4;
/** Lead time that lets both children finish starting before they migrate at the same instant. */
const START_LEAD_MS = 4_000;

interface ChildReport {
  ok: boolean;
  applied?: number;
  schemaVersion?: number;
  tookMs: number;
  busyTimeoutAfter?: number;
  code?: string | null;
  message?: string;
}

interface MigratingChild {
  /** Resolves once the child is about to call runMigrations. */
  migrating: Promise<void>;
  /** Resolves with the child's report when it exits. */
  report: Promise<ChildReport>;
}

/** Boots a "server" in a separate process that migrates `dbPath` at `startAt`. */
function migrateInChild(dbPath: string, startAt: number, lockTimeoutMs?: number): MigratingChild {
  const args = ['--import', 'tsx', CHILD, dbPath, String(startAt), ...(lockTimeoutMs === undefined ? [] : [String(lockTimeoutMs)])];
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  let signalMigrating: () => void = () => undefined;
  const migrating = new Promise<void>((resolve) => { signalMigrating = resolve; });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    output += chunk;
    if (output.includes('migrating\n')) signalMigrating();
  });
  const report = new Promise<ChildReport>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => {
      const line = output.split('\n').find((candidate) => candidate.startsWith('{'));
      if (!line) reject(new Error(`migrate child printed no report: ${output}`));
      else resolve(JSON.parse(line) as ChildReport);
    });
  });
  return { migrating, report };
}

describe('migrations under a database lock', () => {
  let directory: string;
  let dbPath: string;
  let holder: Database.Database;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'promptsheon-migration-lock-'));
    dbPath = join(directory, 'shared.db');
    holder = new Database(dbPath);
    holder.pragma('journal_mode = WAL');
  });

  afterEach(() => {
    if (holder.inTransaction) holder.exec('ROLLBACK');
    holder.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it('makes a second server wait for the first one\'s migration, then find nothing pending', async () => {
    // The first server takes the lock and is part-way through migrating.
    holder.exec('BEGIN EXCLUSIVE');
    const second = migrateInChild(dbPath, Date.now());
    await second.migrating;
    await new Promise((resolve) => setTimeout(resolve, HOLD_MS));
    applyMigrations(holder, loadMigrationsFromDirectory(MIGRATIONS_DIR));
    holder.exec('COMMIT');

    const report = await second.report;
    expect(report).toMatchObject({ ok: true, applied: 0, schemaVersion: NEWEST_VERSION });
    expect(report.tookMs).toBeGreaterThanOrEqual(HOLD_MS - 50);
    // The long wait is for migrating only; serving goes back to failing fast.
    expect(report.busyTimeoutAfter).toBe(SERVING_BUSY_TIMEOUT_MS);
  }, 30_000);

  it('serialises two servers migrating a fresh database at the same instant: together they apply each migration once', async () => {
    const startAt = Date.now() + START_LEAD_MS;
    const reports = await Promise.all([migrateInChild(dbPath, startAt).report, migrateInChild(dbPath, startAt).report]);

    expect(reports.map((report) => report.ok)).toEqual([true, true]);
    // The lock is released between batches (around a migration that turns foreign keys off), so the
    // other server may apply the remaining batches; what must hold is that no migration runs twice.
    const applied = reports.map((report) => report.applied ?? -1);
    expect(applied.every((count) => count >= 0)).toBe(true);
    expect(applied.reduce((sum, count) => sum + count, 0)).toBe(MIGRATION_COUNT);
    expect(schemaVersion(holder)).toBe(NEWEST_VERSION);
    const recorded = holder.prepare('SELECT count(*) AS count FROM _migrations').get() as { count: number };
    expect(recorded.count).toBe(MIGRATION_COUNT);
  }, 30_000);

  it('gives up after its lock timeout without changing anything when the lock is held longer', async () => {
    holder.exec('BEGIN EXCLUSIVE');
    const report = await migrateInChild(dbPath, Date.now(), SERVING_BUSY_TIMEOUT_MS).report;
    holder.exec('ROLLBACK');

    expect(report).toMatchObject({ ok: false, code: 'SQLITE_BUSY' });
    expect(schemaVersion(holder)).toBe(0);
  }, 30_000);
});

describe('runMigrations busy timeout', () => {
  it('waits longer only while migrating, then restores the serving busy timeout', async () => {
    const db = new Database(':memory:');
    try {
      db.pragma(`busy_timeout = ${SERVING_BUSY_TIMEOUT_MS}`);
      await runMigrations(db, { lockTimeoutMs: 60_000 });
      expect(db.pragma('busy_timeout', { simple: true })).toBe(SERVING_BUSY_TIMEOUT_MS);
      expect(schemaVersion(db)).toBe(NEWEST_VERSION);
    } finally {
      db.close();
    }
  });

  it('rejects a lock timeout that is not a non-negative integer', async () => {
    const db = new Database(':memory:');
    try {
      await expect(runMigrations(db, { lockTimeoutMs: -1 })).rejects.toThrow('lockTimeoutMs');
    } finally {
      db.close();
    }
  });
});
