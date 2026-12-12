import Database from 'better-sqlite3';
import { DEFAULT_DB_BUSY_TIMEOUT_MS, type AppConfig } from '@promptsheon/shared';

/**
 * Opens the SQLite database named by the configuration with the pragmas the server relies on. The
 * caller owns the connection and must close it.
 *
 * In WAL mode a read never waits on a writer; a write waits for another
 * connection's write lock for the configured busy timeout. better-sqlite3
 * waits synchronously, blocking every request the process serves, so the
 * timeout is short and a write that runs out of it throws `SQLITE_BUSY`
 * (see {@link isDatabaseBusy}) for the caller to answer or retry.
 */
export function createConnection(config: AppConfig): Database.Database {
  const db = new Database(config.server.dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma(`busy_timeout = ${config.server.dbBusyTimeoutMs ?? DEFAULT_DB_BUSY_TIMEOUT_MS}`);
  return db;
}
