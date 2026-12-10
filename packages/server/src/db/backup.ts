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

/** Suffix given to a destination sidecar while a restore is replacing the database. */
const SET_ASIDE_SUFFIX = '.pre-restore';

/** A sidecar file moved out of the way during a restore, and where it came from. */
interface SetAsideFile {
  original: string;
  setAside: string;
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/**
 * Moves the destination's existing sidecar files aside, appending each one moved to `setAside` as it
 * goes so the caller can put them back even when a later move fails.
 */
async function setAsideSidecars(destination: string, setAside: SetAsideFile[]): Promise<void> {
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    const original = `${destination}${suffix}`;
    const file = { original, setAside: `${original}${SET_ASIDE_SUFFIX}` };
    await rm(file.setAside, { force: true });
    try {
      await rename(original, file.setAside);
    } catch (error) {
      if (isMissingFileError(error)) continue;
      throw error;
    }
    setAside.push(file);
  }
}

/** Puts set-aside sidecars back; returns the errors of any that could not be moved back. */
async function putBackSidecars(setAside: SetAsideFile[]): Promise<unknown[]> {
  const errors: unknown[] = [];
  for (const file of setAside) {
    try {
      await rename(file.setAside, file.original);
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}

/**
 * Verify a SQLite backup and atomically restore it to a database path.
 *
 * The destination must be stopped. Its write-ahead log, shared-memory index and rollback journal
 * are moved aside (as `<file>.pre-restore`) before the restored file takes its place, because
 * SQLite would otherwise replay frames from the replaced database over the restored pages on the
 * next open; they are deleted once the restored file is in place. If any step fails, the moved
 * sidecars are put back, so the old database keeps its un-checkpointed frames. Should putting one
 * back fail too, the error is an `AggregateError` and the file stays at its `.pre-restore` path.
 */
export async function restoreDatabase(source: string, destination: string): Promise<DatabaseRestoreResult> {
  const integrity = verifyDatabaseIntegrity(source);
  if (!integrity.valid) throw new Error(`Restore source failed integrity check: ${integrity.result}`);
  const temporaryDestination = `${destination}.restore.tmp`;
  await mkdir(dirname(destination), { recursive: true });
  await rm(temporaryDestination, { force: true });
  const setAside: SetAsideFile[] = [];
  try {
    await copyFile(source, temporaryDestination);
    await chmod(temporaryDestination, 0o600);
    await setAsideSidecars(destination, setAside);
    await rename(temporaryDestination, destination);
  } catch (error) {
    await rm(temporaryDestination, { force: true });
    const putBackErrors = await putBackSidecars(setAside);
    if (putBackErrors.length > 0) {
      throw new AggregateError(
        [error, ...putBackErrors],
        `Restore failed and some of the destination's sidecar files remain at *${SET_ASIDE_SUFFIX}`,
      );
    }
    throw error;
  }
  for (const file of setAside) await rm(file.setAside, { force: true });
  return { source, destination };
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
