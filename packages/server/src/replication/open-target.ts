import Database from 'better-sqlite3';
import { validateEndpointUrl } from '../config/validate.js';
import { runMigrations } from '../db/index.js';
import { FileTarget, HttpTarget, type ReplicationTarget } from './targets.js';

/** Prefix of a replica target that is a SQLite file on this host. */
const FILE_TARGET_PREFIX = 'file:';

/** How {@link openReplicationTarget} reaches and prepares the replica. */
export interface ReplicationTargetOptions {
  /** Token sent to an HTTP replica on every request; required for one. */
  ingestToken: string;
  /**
   * How long migrating a file replica waits for another process's write lock
   * (`PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS`, validated by the caller).
   */
  lockTimeoutMs: number;
  /** Whether an HTTP replica off this host must use https. */
  production: boolean;
}

/**
 * Opens the replica `spec` names: `file:<path>` for a SQLite file, migrated
 * here under `lockTimeoutMs` so a replica another process is migrating is
 * waited for rather than migrated twice, or an http(s) URL for a replica
 * server that ingests frames.
 *
 * @throws Error when the spec is neither, an HTTP target has no ingest token
 *   or an unsafe URL, or a file replica cannot be migrated (`SQLITE_BUSY` once
 *   the lock wait runs out); a file replica's connection is closed then
 */
export async function openReplicationTarget(spec: string, options: ReplicationTargetOptions): Promise<ReplicationTarget> {
  if (spec.startsWith(FILE_TARGET_PREFIX)) {
    const db = new Database(spec.slice(FILE_TARGET_PREFIX.length));
    try {
      db.pragma('foreign_keys = ON');
      await runMigrations(db, { lockTimeoutMs: options.lockTimeoutMs });
    } catch (err) {
      db.close();
      throw err;
    }
    return new FileTarget(db);
  }
  if (spec.startsWith('http://') || spec.startsWith('https://')) {
    if (!options.ingestToken) {
      throw new Error('PROMPTSHEON_AUDIT_REPLICA_INGEST_TOKEN is required for an HTTP replica target');
    }
    // The target receives the ingest token on every request.
    validateEndpointUrl('replication target', spec, { production: options.production, carriesCredential: true });
    return new HttpTarget(spec, options.ingestToken);
  }
  throw new Error(`unrecognised target spec: ${spec}`);
}
