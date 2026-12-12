import Database from 'better-sqlite3';

/**
 * Whether `error` is SQLite refusing a statement because another connection
 * holds the lock it needs past the busy timeout (`SQLITE_BUSY`, or
 * `SQLITE_LOCKED` within one connection's shared cache). The statement, and
 * the transaction it ran in, did not commit, so running it again later is
 * safe.
 */
export function isDatabaseBusy(error: unknown): boolean {
  return error instanceof Database.SqliteError && (error.code.startsWith('SQLITE_BUSY') || error.code.startsWith('SQLITE_LOCKED'));
}

/** How {@link retryWhileBusy} paces its attempts. */
export interface BusyRetryOptions {
  /** Most attempts in all, the first included. */
  attempts: number;
  /** Wait before the second attempt; each later wait doubles it. */
  delayMs: number;
}

/**
 * Runs a synchronous database write, and runs it again while it fails only
 * because the database is busy, waiting between attempts without blocking
 * the event loop. Any other failure, and the busy failure of the last
 * attempt, is thrown.
 */
export async function retryWhileBusy<T>(write: () => T, options: BusyRetryOptions): Promise<T> {
  if (!Number.isInteger(options.attempts) || options.attempts < 1) throw new Error('attempts must be a positive integer');
  for (let attempt = 1; ; attempt++) {
    try {
      return write();
    } catch (error) {
      if (!isDatabaseBusy(error) || attempt >= options.attempts) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, options.delayMs * 2 ** (attempt - 1)));
  }
}

/**
 * Reads how many rows the connection has inserted, updated or deleted since
 * it opened (`total_changes()`), counting rows written by triggers and by
 * transactions that later rolled back. Two equal readings mean the
 * connection changed no row in between, so it committed none.
 */
export function rowChangeCounter(db: Database.Database): () => number {
  const statement = db.prepare('SELECT total_changes()').pluck();
  return () => {
    const value: unknown = statement.get();
    if (typeof value !== 'number') throw new Error(`total_changes() returned ${String(value)}`);
    return value;
  };
}
