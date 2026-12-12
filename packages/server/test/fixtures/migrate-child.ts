// Child process for migration-lock.test.ts: a server booting on a shared database runs its migrations.
// Prints one JSON line describing the run, or the error it failed with.
import Database from 'better-sqlite3';
import { schemaVersion } from '@promptsheon/shared';
import { runMigrations } from '../../src/db/migrate.js';

/** The serving busy timeout, as createConnection sets it by default. */
const SERVING_BUSY_TIMEOUT_MS = 250;

const [dbPath, startAtArg, lockTimeoutArg] = process.argv.slice(2);
if (!dbPath || !startAtArg) throw new Error('usage: migrate-child <dbPath> <startAtEpochMs> [lockTimeoutMs]');
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma(`busy_timeout = ${SERVING_BUSY_TIMEOUT_MS}`);

// Both children start migrating at the same instant, whatever their start-up time.
const startAt = Number(startAtArg);
while (Date.now() < startAt) { /* spin: a timer is too coarse to line the two up */ }
process.stdout.write('migrating\n');
const startedAt = Date.now();
try {
  const run = await runMigrations(db, lockTimeoutArg === undefined ? {} : { lockTimeoutMs: Number(lockTimeoutArg) });
  process.stdout.write(`${JSON.stringify({
    ok: true,
    applied: run.applied.length,
    schemaVersion: schemaVersion(db),
    tookMs: Date.now() - startedAt,
    busyTimeoutAfter: db.pragma('busy_timeout', { simple: true }),
  })}\n`);
} catch (error) {
  const code = error instanceof Database.SqliteError ? error.code : null;
  process.stdout.write(`${JSON.stringify({ ok: false, code, message: error instanceof Error ? error.message : String(error), tookMs: Date.now() - startedAt })}\n`);
} finally {
  db.close();
}
