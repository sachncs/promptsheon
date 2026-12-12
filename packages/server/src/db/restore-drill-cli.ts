/**
 * Restore drill: builds a migrated database at a chosen volume through the
 * real repositories, backs it up and restores it with the production
 * backup code, and proves the copy is whole: SQLite integrity, identical row
 * counts in every table, the same migration level, and an audit hash chain
 * that still verifies. Prints one JSON report with timings.
 *
 *   PROMPTSHEON_DRILL_DIR=/path PROMPTSHEON_DRILL_TRACES=20000 pnpm db:restore-drill
 *
 * Everything is written under PROMPTSHEON_DRILL_DIR, which must not exist or
 * be empty; nothing else is touched. The source database is migrated under
 * PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS (default 120000, 0 to 3600000, as for
 * the server), which is validated before the directory is created.
 */
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import Database from 'better-sqlite3';
import { AuditChain } from '../audit/chain.js';
import { migrationLockTimeoutFromEnv } from '../config/env.js';
import { TraceRepo } from '../repos/trace.js';
import { backupDatabase, restoreDatabase, verifyDatabaseIntegrity } from './backup.js';
import { openMigratedDatabase } from './open-migrated.js';

const SPANS_PER_TRACE = 5;
const BATCH_SIZE = 1_000;
const PAYLOAD = 'x'.repeat(512);

function positiveInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

function rowCounts(db: Database.Database): Map<string, number> {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>;
  return new Map(tables.map(({ name }) => [name, (db.prepare(`SELECT count(*) AS c FROM "${name}"`).get() as { c: number }).c]));
}

function secondsSince(start: number): number {
  return Math.round(performance.now() - start) / 1000;
}

async function main(): Promise<void> {
  const dir = process.env['PROMPTSHEON_DRILL_DIR'];
  if (!dir) throw new Error('PROMPTSHEON_DRILL_DIR is required');
  if (existsSync(dir) && readdirSync(dir).length > 0) throw new Error(`${dir} is not empty; the drill only writes to a fresh directory`);
  const traces = positiveInteger('PROMPTSHEON_DRILL_TRACES', 20_000);
  const lockTimeoutMs = migrationLockTimeoutFromEnv();
  mkdirSync(dir, { recursive: true });
  const backupPath = join(dir, 'backup.db');
  const restoredPath = join(dir, 'restored.db');

  const seedStart = performance.now();
  const source = await openMigratedDatabase(join(dir, 'source.db'), { lockTimeoutMs });
  source.pragma('journal_mode = WAL');
  const repo = new TraceRepo(source);
  const audit = new AuditChain(source);
  // One trace, its spans and one audit entry per iteration: the shapes that grow in production.
  const seed = source.transaction((from: number, to: number) => {
    for (let index = from; index < to; index += 1) {
      const run = repo.startRun({ organizationId: `org-${index % 16}`, name: `drill-${index}`, model: 'claude-haiku-5-5' });
      for (let span = 0; span < SPANS_PER_TRACE; span += 1) {
        repo.addSpan({ traceRunId: run.id, name: `span-${span}`, inputText: PAYLOAD, outputText: PAYLOAD, promptTokens: 100, completionTokens: 50, costUsd: 0.0001 });
      }
      audit.append({ userId: 'system', action: 'drill.write', resource: run.id, details: '{}', resourceKind: 'trace', resourceId: run.id });
    }
  });
  for (let from = 0; from < traces; from += BATCH_SIZE) seed(from, Math.min(traces, from + BATCH_SIZE));
  source.pragma('wal_checkpoint(TRUNCATE)');
  const seedSeconds = secondsSince(seedStart);
  const sourceCounts = rowCounts(source);

  const backupStart = performance.now();
  const backup = await backupDatabase(source, backupPath);
  const backupSeconds = secondsSince(backupStart);
  source.close();
  if (!verifyDatabaseIntegrity(backupPath).valid) throw new Error('backup failed its integrity check');

  const restoreStart = performance.now();
  await restoreDatabase(backupPath, restoredPath);
  const restoreSeconds = secondsSince(restoreStart);
  const integrity = verifyDatabaseIntegrity(restoredPath);

  const restored = new Database(restoredPath);
  const restoredCounts = rowCounts(restored);
  const mismatchedTables = [...sourceCounts].filter(([table, count]) => restoredCounts.get(table) !== count).map(([table]) => table);
  const migrations = (restored.prepare('SELECT count(*) AS c FROM _migrations').get() as { c: number }).c;
  const chain = new AuditChain(restored).verify();
  restored.close();

  console.log(JSON.stringify({
    traces,
    rows: [...sourceCounts.values()].reduce((sum, count) => sum + count, 0),
    databaseMiB: Math.round(statSync(backupPath).size / 1024 / 1024),
    seedSeconds,
    backupSeconds,
    restoreSeconds,
    backupPages: backup.totalPages,
    integrity: integrity.result,
    tables: sourceCounts.size,
    mismatchedTables,
    migrations,
    auditChainValid: chain.valid,
  }));
  if (!integrity.valid || mismatchedTables.length > 0 || !chain.valid) process.exitCode = 1;
}

await main();
