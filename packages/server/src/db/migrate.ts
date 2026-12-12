import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import {
  applyMigrations,
  DEFAULT_MIGRATION_LOCK_TIMEOUT_MS,
  loadMigrationsFromDirectory,
  pendingMigrations,
  schemaVersion,
  type AppConfig,
  type MigrationReport,
} from '@promptsheon/shared';
import { backupDatabase, verifyDatabaseIntegrity } from './backup.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'shared', 'db', 'migrations');

/** Directory, beside the database file, that holds pre-migration backups unless configured otherwise. */
const DEFAULT_BACKUP_DIRECTORY_NAME = 'backups';

/**
 * How long a migrating server waits for the write lock another process holds, such as a second
 * server migrating the same database, unless `PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS` says otherwise.
 * Defined in `@promptsheon/shared` beside the serving busy timeout; re-exported here for callers
 * of {@link runMigrations}.
 */
export { DEFAULT_MIGRATION_LOCK_TIMEOUT_MS };

/** Options for {@link runMigrations}. */
export interface RunMigrationsOptions {
  /** Where pre-migration backups are written; defaults to `backups/` beside the database file. */
  backupDirectory?: string;
  /** Busy timeout while migrating; defaults to {@link DEFAULT_MIGRATION_LOCK_TIMEOUT_MS}. */
  lockTimeoutMs?: number;
}

/**
 * The {@link runMigrations} options a server configuration asks for: its migration lock wait
 * (`PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS`), or the default when the configuration sets none.
 */
export function migrationOptionsFromConfig(config: Pick<AppConfig, 'server'>): RunMigrationsOptions {
  const lockTimeoutMs = config.server.migrationLockTimeoutMs;
  return lockTimeoutMs === undefined ? {} : { lockTimeoutMs };
}

/** What {@link runMigrations} did, including the backup it took first. */
export interface MigrationRun extends MigrationReport {
  /** Path of the backup taken before migrating, or null when none was needed. */
  backupPath: string | null;
}

function backupFileName(version: number): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return `pre-migrate-v${version}-${stamp}.sqlite`;
}

/**
 * Copies a database that is about to be migrated, so a migration that goes wrong can be undone by
 * restoring the copy. The copy is integrity-checked; any failure aborts before migrating.
 */
async function backupBeforeMigrating(db: Database.Database, version: number, directory: string): Promise<string> {
  const { destination } = await backupDatabase(db, join(directory, backupFileName(version)));
  const integrity = verifyDatabaseIntegrity(destination);
  if (!integrity.valid) {
    throw new Error(`pre-migration backup ${destination} failed its integrity check: ${integrity.result}`);
  }
  return destination;
}

/**
 * Runs `PRAGMA quick_check` once. It reads every page, so it belongs at boot, not in readiness
 * probes that arrive every few seconds.
 *
 * @throws Error carrying SQLite's first finding when the database is damaged
 */
function assertQuickCheckPasses(db: Database.Database): void {
  const result: unknown = db.pragma('quick_check', { simple: true });
  if (result !== 'ok') {
    throw new Error(`database ${db.name} failed PRAGMA quick_check, refusing to start: ${String(result)}`);
  }
}

/**
 * Applies every pending migration in order and records it with its checksum. Safe to run on every
 * boot; already applied migrations are skipped.
 *
 * When migrations are pending on a file-backed database that already has a schema, the database
 * is first backed up to `pre-migrate-v<version>-<timestamp>.sqlite` in the backup directory. A
 * fresh or in-memory database has nothing to lose and is not backed up.
 *
 * Before anything else the database must pass `PRAGMA quick_check`; this is the server's one
 * integrity scan per boot, so a damaged database stops the server instead of being migrated.
 *
 * Migrating holds the database's write lock for the whole run (see `applyMigrations`), so a
 * second server booting at the same time waits, then finds nothing pending. The wait uses
 * `lockTimeoutMs` as the busy timeout instead of the short serving one, which is restored
 * afterwards. Both servers may take a backup first, when both see pending migrations before
 * either holds the lock; each backup is a consistent copy of what was committed, so the second
 * is redundant but harmless.
 *
 * @returns the schema version reached, what changed and the backup taken; callers should log
 *   backfilled checksums
 * @throws MigrationError when the database is newer than this build, an applied migration's file
 *   is missing or changed, or a pending migration is older than an applied one
 * @throws Error when the database fails `quick_check`, or the backup cannot be written or
 *   verified; nothing is migrated then
 * @throws SqliteError `SQLITE_BUSY` when another process holds the write lock for longer than
 *   `lockTimeoutMs`; the batch being waited for is not applied, but batches this call committed
 *   before it stay applied (see `applyMigrations`)
 */
export async function runMigrations(db: Database.Database, options: RunMigrationsOptions = {}): Promise<MigrationRun> {
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_MIGRATION_LOCK_TIMEOUT_MS;
  if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs < 0) throw new Error('lockTimeoutMs must be a non-negative integer');
  const migrations = loadMigrationsFromDirectory(MIGRATIONS_DIR);
  assertQuickCheckPasses(db);
  const currentVersion = schemaVersion(db);
  let backupPath: string | null = null;
  if (!db.memory && currentVersion > 0 && pendingMigrations(db, migrations).length > 0) {
    const directory = options.backupDirectory ?? join(dirname(db.name), DEFAULT_BACKUP_DIRECTORY_NAME);
    backupPath = await backupBeforeMigrating(db, currentVersion, directory);
  }
  const servingBusyTimeout = busyTimeoutOf(db);
  db.pragma(`busy_timeout = ${lockTimeoutMs}`);
  try {
    return { ...applyMigrations(db, migrations), backupPath };
  } finally {
    db.pragma(`busy_timeout = ${servingBusyTimeout}`);
  }
}

/** The connection's busy timeout in milliseconds. */
function busyTimeoutOf(db: Database.Database): number {
  const value: unknown = db.pragma('busy_timeout', { simple: true });
  if (typeof value !== 'number') throw new Error(`PRAGMA busy_timeout returned ${String(value)}`);
  return value;
}
