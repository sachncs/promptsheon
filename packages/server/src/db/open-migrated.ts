import Database from 'better-sqlite3';
import { runMigrations } from './migrate.js';

/** Options for {@link openMigratedDatabase}. */
export interface OpenMigratedDatabaseOptions {
  /**
   * How long migrating waits for another process's write lock
   * (`PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS`, read and validated by the caller
   * with `migrationLockTimeoutFromEnv`).
   */
  lockTimeoutMs: number;
}

/**
 * Opens the SQLite file at `path` with foreign keys enforced and migrates it
 * under `lockTimeoutMs`, so a database another process is migrating is waited
 * for rather than migrated twice. Used by the command-line tools that migrate
 * a database without loading the whole server configuration (the firewall
 * sidecar, the replication daemon's file replica and the restore drill). The
 * caller owns the returned connection and must close it.
 *
 * @throws Error when the database cannot be opened or migrated (`SQLITE_BUSY`
 *   once the lock wait runs out); the connection is closed first
 */
export async function openMigratedDatabase(path: string, options: OpenMigratedDatabaseOptions): Promise<Database.Database> {
  const db = new Database(path);
  try {
    db.pragma('foreign_keys = ON');
    await runMigrations(db, { lockTimeoutMs: options.lockTimeoutMs });
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}
