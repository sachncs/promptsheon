import Database from 'better-sqlite3';
import { chmod, copyFile, mkdir, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Result of an online backup: destination path and the pages copied and remaining. */
export interface DatabaseBackupResult {
  destination: string;
  totalPages: number;
  remainingPages: number;
}

/** Result of a SQLite integrity check: whether it is valid and the raw result. */
export interface DatabaseIntegrityResult {
  valid: boolean;
  result: string;
}

/** Source and destination paths of a completed restore. */
export interface DatabaseRestoreResult {
  source: string;
  destination: string;
}

/**
 * Create an atomic SQLite backup beside the live database.
 *
 * SQLite's online backup API keeps the source database available while the
 * copy is taken. The temporary file is renamed only after the copy succeeds,
 * so an interrupted backup cannot replace the last known-good artifact.
 */
export async function backupDatabase(
  database: Database.Database,
  destination: string,
): Promise<DatabaseBackupResult> {
  const temporaryDestination = `${destination}.tmp`;
  await mkdir(dirname(destination), { recursive: true });
  await rm(temporaryDestination, { force: true });

  try {
    const metadata = await database.backup(temporaryDestination);
    await chmod(temporaryDestination, 0o600);
    await rename(temporaryDestination, destination);
    return {
      destination,
      totalPages: metadata.totalPages,
      remainingPages: metadata.remainingPages,
    };
  } catch (error) {
    await rm(temporaryDestination, { force: true });
    throw error;
  }
}

/** Files SQLite keeps beside a database; they describe that database's pages and nothing else. */
const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

/**
 * Verify a SQLite backup and atomically restore it to a database path.
 *
 * The destination must be stopped: its write-ahead log, shared-memory index and rollback journal
 * are deleted before the restored file takes its place, because SQLite would otherwise replay
 * frames from the replaced database over the restored pages on the next open. If deleting them
 * fails, the restore aborts and the destination file is left untouched.
 */
export async function restoreDatabase(source: string, destination: string): Promise<DatabaseRestoreResult> {
  const integrity = verifyDatabaseIntegrity(source);
  if (!integrity.valid) throw new Error(`Restore source failed integrity check: ${integrity.result}`);
  const temporaryDestination = `${destination}.restore.tmp`;
  await mkdir(dirname(destination), { recursive: true });
  await rm(temporaryDestination, { force: true });
  try {
    await copyFile(source, temporaryDestination);
    await chmod(temporaryDestination, 0o600);
    for (const suffix of SQLITE_SIDECAR_SUFFIXES) await rm(`${destination}${suffix}`, { force: true });
    await rename(temporaryDestination, destination);
    return { source, destination };
  } catch (error) {
    await rm(temporaryDestination, { force: true });
    throw error;
  }
}

/**
 * Run SQLite's integrity check against a backup without mutating it.
 */
export function verifyDatabaseIntegrity(databasePath: string): DatabaseIntegrityResult {
  const database = new Database(databasePath, { readonly: true });
  try {
    const row = database.pragma('integrity_check', { simple: true }) as unknown;
    const result = typeof row === 'string' ? row : String(row);
    return { valid: result === 'ok', result };
  } catch (error) {
    return {
      valid: false,
      result: error instanceof Error ? error.message : String(error),
    };
  } finally {
    database.close();
  }
}
