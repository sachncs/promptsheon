import { createHash, getFips, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { AuditEntry } from '@promptsheon/shared';
import type { AuditReplicationFrame } from '../application/audit-replication-service.js';

/**
 * Compute the SHA-256 of an audit entry's hash input.
 *
 * When `fipsMode` is true the function requires Node to be running
 * against a FIPS-validated OpenSSL provider (`crypto.getFips() === 1`).
 * If FIPS isn't actually active the call throws rather than silently
 * downgrading to non-FIPS crypto — that would defeat the purpose of
 * the gate.
 *
 * Pure function: no module-level state, so it's safe to call from
 * tests and from both the append and verify paths.
 */
export function computeHash(data: string, fipsMode: boolean): string {
  if (fipsMode && getFips() !== 1) {
    throw new Error(
      'PROMPTSHEON_FIPS_MODE=true but Node is not running against a ' +
        'FIPS-validated OpenSSL provider. Refusing to compute the audit hash.',
    );
  }
  return createHash('sha256').update(data).digest('hex');
}

/** The hashed fields of an audit entry: everything an entry's hash commits to. */
interface HashedAuditFields {
  userId: string;
  action: string;
  resource: string;
  details: string;
  previousHash: string;
}

/**
 * Serialize the fields an entry's hash commits to. The single definition shared by append, verify
 * and ingest, so the three can never disagree on what a valid entry is.
 */
function hashInputOf(fields: HashedAuditFields): string {
  return JSON.stringify({
    userId: fields.userId,
    action: fields.action,
    resource: fields.resource,
    details: fields.details,
    previousHash: fields.previousHash,
  });
}

/**
 * Why a replicated audit frame was refused:
 * - `CHAIN_MISMATCH`: the frame does not extend the replica's head (wrong previous hash, or a row
 *   id that does not advance), so a frame is missing or the primary forked.
 * - `HASH_MISMATCH`: the frame's entry hash does not match its content.
 * - `CONFLICT`: a stored entry already has this id with a different hash.
 * - `UNKNOWN_USER`: the entry's author does not exist on the replica.
 */
export type AuditIngestErrorCode = 'CHAIN_MISMATCH' | 'HASH_MISMATCH' | 'CONFLICT' | 'UNKNOWN_USER';

/** Thrown by {@link AuditChain.ingest} when a replicated frame would corrupt the replica's chain. */
export class AuditIngestError extends Error {
  constructor(
    readonly code: AuditIngestErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AuditIngestError';
  }
}

/**
 * Append-only audit log in which every entry commits to the hash of its predecessor, so any edit or
 * deletion breaks verification. Supports append, verification, per-organization reads and ingestion
 * of replicated entries.
 */
export class AuditChain {
  constructor(
    private db: Database.Database,
    private fipsMode = false,
  ) {
    db.prepare(
      `INSERT OR IGNORE INTO audit_chain_state (id, last_hash, last_rowid)
       VALUES (0, '', 0)`
    ).run();
  }

  /**
   * Resolve the audit_entries.user_id to a real users.id. If the
   * supplied userId doesn't exist, fall back to the system seed user
   * (created by migration 005) so background processes don't violate
   * the FK constraint.
   */
  private resolveUserId(userId: string): string {
    if (userId === 'system' || !userId) return 'api';
    const row = this.db.prepare('SELECT id FROM users WHERE id = ?').get(userId) as { id: string } | undefined;
    if (row) return userId;
    return 'api';
  }

  append(entry: {
    userId: string;
    action: string;
    resource: string;
    details: string;
    resourceKind: string;
    resourceId: string;
  }): AuditEntry {
    const chainState = this.db.prepare(
      'SELECT last_hash FROM audit_chain_state WHERE id = 0'
    ).get() as { last_hash: string } | undefined;
    const previousHash = chainState?.last_hash ?? '';

    const userId = this.resolveUserId(entry.userId);
    const entryHash = computeHash(hashInputOf({ ...entry, userId, previousHash }), this.fipsMode);

    const id = randomUUID();
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO audit_entries (id, user_id, action, resource, details, timestamp, previous_hash, entry_hash, timestamp_str, resource_kind, resource_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, userId, entry.action, entry.resource, entry.details, now, previousHash, entryHash, now, entry.resourceKind, entry.resourceId);

    this.db.prepare(
      `INSERT INTO audit_chain_state (id, last_hash, last_rowid, updated_by_app)
       VALUES (0, ?, last_insert_rowid(), 1)
       ON CONFLICT(id) DO UPDATE SET
         last_hash = excluded.last_hash,
         last_rowid = excluded.last_rowid,
         updated_by_app = 1`
    ).run(entryHash);

    return {
      id,
      userId: entry.userId,
      action: entry.action,
      resource: entry.resource,
      details: entry.details,
      timestamp: now,
      previousHash,
      entryHash,
      timestampStr: now,
      resourceKind: entry.resourceKind,
      resourceId: entry.resourceId,
    };
  }

  verify(): { valid: boolean; brokenAt?: string } {
    const entries = this.db.prepare(
      `SELECT id,
              user_id AS userId,
              action,
              resource,
              details,
              timestamp,
              previous_hash AS previousHash,
              entry_hash AS entryHash,
              timestamp_str AS timestampStr,
              resource_kind AS resourceKind,
              resource_id AS resourceId
       FROM audit_entries
       ORDER BY rowid ASC`
    ).all() as AuditEntry[];
    let expectedPrevious = '';

    for (const entry of entries) {
      if (entry.previousHash !== expectedPrevious) {
        return { valid: false, brokenAt: entry.id };
      }
      // Same hash function as append() so FIPS mode is enforced
      // consistently on write and verify.
      const computedHash = computeHash(hashInputOf(entry), this.fipsMode);
      if (computedHash !== entry.entryHash) {
        return { valid: false, brokenAt: entry.id };
      }
      expectedPrevious = entry.entryHash;
    }

    return { valid: true };
  }

  /** Return audit entries authored by users belonging to one organization. */
  entriesForOrganization(organizationId: string): AuditEntry[] {
    return this.db
      .prepare(
        `SELECT ae.id,
                ae.user_id AS userId,
                ae.action,
                ae.resource,
                ae.details,
                ae.timestamp,
                ae.previous_hash AS previousHash,
                ae.entry_hash AS entryHash,
                ae.timestamp_str AS timestampStr,
                ae.resource_kind AS resourceKind,
                ae.resource_id AS resourceId
         FROM audit_entries ae
         JOIN users u ON u.id = ae.user_id
         WHERE u.org_id = ?
         ORDER BY ae.rowid ASC`,
      )
      .all(organizationId) as AuditEntry[];
  }

  getChainState(): { lastHash: string; lastRowid: number } {
    return this.db.prepare(
      'SELECT last_hash as lastHash, last_rowid as lastRowid FROM audit_chain_state WHERE id = 0'
    ).get() as { lastHash: string; lastRowid: number };
  }

  /**
   * Persist one frame replicated from a primary, in a single transaction. The frame is accepted
   * only if it extends this chain's head (its previous hash is the head's hash and its row id
   * advances), its author exists here and its entry hash matches its content, so a replica never
   * stores an entry its own {@link verify} would reject. Replaying a stored frame is a no-op
   * reported as `duplicate`, which keeps the replicator's retries idempotent.
   *
   * A replica must not also {@link append} entries of its own: a local entry moves the head to a
   * row the primary never produced, so every later frame fails with `CHAIN_MISMATCH`.
   *
   * @throws {AuditIngestError} when the frame would break or fork the chain.
   */
  ingest(frame: AuditReplicationFrame): { duplicate: boolean } {
    return this.db.transaction((f: AuditReplicationFrame) => {
      const { entry } = f;
      const stored = this.db
        .prepare('SELECT entry_hash AS entryHash FROM audit_entries WHERE id = ?')
        .get(entry.id) as { entryHash: string } | undefined;
      if (stored) {
        if (stored.entryHash === entry.entryHash) return { duplicate: true };
        throw new AuditIngestError('CONFLICT', `audit entry ${entry.id} is already stored with a different hash`);
      }

      const head = this.getChainState();
      if (f.previousHash !== head.lastHash || f.rowid <= head.lastRowid) {
        throw new AuditIngestError(
          'CHAIN_MISMATCH',
          `frame at rowid ${f.rowid} does not extend the replica head at rowid ${head.lastRowid}`,
        );
      }
      if (!this.db.prepare('SELECT 1 FROM users WHERE id = ?').get(entry.userId)) {
        throw new AuditIngestError('UNKNOWN_USER', `audit entry ${entry.id} names a user this replica does not know`);
      }
      const computedHash = computeHash(hashInputOf({ ...entry, previousHash: f.previousHash }), this.fipsMode);
      if (computedHash !== entry.entryHash) {
        throw new AuditIngestError('HASH_MISMATCH', `audit entry ${entry.id} does not match its entry hash`);
      }

      this.db
        .prepare(
          `INSERT INTO audit_entries
             (id, user_id, action, resource, details, timestamp, previous_hash, entry_hash, timestamp_str, resource_kind, resource_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          entry.id,
          entry.userId,
          entry.action,
          entry.resource,
          entry.details,
          entry.timestamp,
          f.previousHash,
          entry.entryHash,
          entry.timestamp,
          entry.resourceKind,
          entry.resourceId,
        );
      this.db
        .prepare(
          `UPDATE audit_chain_state
           SET last_hash = ?, last_rowid = ?, updated_by_app = 1
           WHERE id = 0`,
        )
        .run(entry.entryHash, f.rowid);
      return { duplicate: false };
    })(frame);
  }
}
