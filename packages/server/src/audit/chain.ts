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

/** Which page of an organization's audit log {@link AuditChain.recentPageForOrganization} returns. */
export interface RecentAuditPage {
  /** Only entries whose resource is exactly this. */
  resource?: string;
  /** Only entries about the resource with exactly this id, such as one release's lifecycle. */
  resourceId?: string;
  /** Only entries whose action is exactly this. */
  action?: string;
  /** Most entries returned. */
  limit: number;
  /** Matching entries skipped, counted from the newest. */
  offset: number;
}

/** What a caller supplies for one audit entry; the chain adds its id, time and hashes. */
export interface AuditEntryInput {
  userId: string;
  action: string;
  resource: string;
  details: string;
  resourceKind: string;
  resourceId: string;
  /**
   * The organization the action was taken in, which decides whose audit log and report show the
   * entry. Pass the request's organization whenever there is one: when omitted, the entry is filed
   * under the actor's home organization, which is wrong for a member acting in another of their
   * organizations. Not part of the entry's hash.
   */
  organizationId?: string;
}

/**
 * SQL for the organization an appended or ingested entry is filed under: the one named (first
 * parameter), else the home organization of the actor (second parameter).
 */
const ORGANIZATION_OF_ENTRY_SQL = 'COALESCE(?, (SELECT org_id FROM users WHERE id = ?))';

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

/** Outcome of verifying the whole chain: intact, or broken at the first entry that fails. */
export interface AuditVerification {
  valid: boolean;
  /** Id of the first entry that does not link to or match its predecessor; absent when valid. */
  brokenAt?: string;
}

/** Largest page of audit entries {@link AuditChain.pageForOrganization} returns. */
export const AUDIT_REPORT_PAGE_MAX = 1000;

/** Selection and position of one page of an organization's audit entries. */
export interface AuditPageFilter {
  /** Page size; clamped to 1..{@link AUDIT_REPORT_PAGE_MAX}. */
  limit: number;
  /** Position after which the page starts, from {@link decodeAuditCursor}; omit for the first page. */
  cursor?: number;
  actor?: string;
  resource?: string;
  action?: string;
  /** Inclusive lower bound on the entry timestamp, compared as text. */
  fromTime?: string;
  /** Inclusive upper bound on the entry timestamp, compared as text. */
  toTime?: string;
}

/** One page of audit entries and the opaque cursor of the next page, or null when this is the last. */
export interface AuditPage {
  entries: AuditEntry[];
  nextCursor: string | null;
}

/** Encodes the position just after the entry at chain position `position` as an opaque, URL-safe cursor. */
export function encodeAuditCursor(position: number): string {
  return Buffer.from(JSON.stringify(['audit', position]), 'utf8').toString('base64url');
}

/** Decodes a cursor from {@link encodeAuditCursor} into its chain position, or returns null when it is not one. */
export function decodeAuditCursor(cursor: string): number | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(decoded) || decoded.length !== 2 || decoded[0] !== 'audit') return null;
  const position: unknown = decoded[1];
  return typeof position === 'number' && Number.isSafeInteger(position) && position > 0 ? position : null;
}

/**
 * Append-only audit log in which every entry commits to the hash of its predecessor, so any edit or
 * deletion breaks verification. Supports append, verification, per-organization reads and ingestion
 * of replicated entries.
 */
export class AuditChain {
  /** The last full verification and the chain state it was computed at; see {@link verifyCurrentHead}. */
  private lastVerification: { stateKey: string; result: AuditVerification } | null = null;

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

  /**
   * Appends one entry. The entry and the chain head that points at it are
   * written in one transaction, so a refused write keeps neither; inside a
   * caller's transaction they commit or roll back with it.
   */
  append(entry: AuditEntryInput): AuditEntry {
    return this.db.transaction(() => this.appendInTransaction(entry)).immediate();
  }

  /**
   * Makes a change and appends the audit entry that records it in one
   * transaction, so both are kept or neither is: a write refused on a locked
   * database leaves no change without its entry, and a client that sends the
   * request again makes the change afresh rather than finding it done.
   * `change` must write through this chain's connection and must be
   * synchronous. `entryOf` returns null when the change did nothing worth
   * recording, such as a delete that found no row; then no entry is appended.
   */
  recordChange<T>(change: () => T, entryOf: (result: T) => AuditEntryInput | null): T {
    return this.db.transaction(() => {
      const result = change();
      const entry = entryOf(result);
      if (entry) this.appendInTransaction(entry);
      return result;
    }).immediate();
  }

  private appendInTransaction(entry: AuditEntryInput): AuditEntry {
    const chainState = this.db.prepare(
      'SELECT last_hash FROM audit_chain_state WHERE id = 0'
    ).get() as { last_hash: string } | undefined;
    const previousHash = chainState?.last_hash ?? '';

    const userId = this.resolveUserId(entry.userId);
    const entryHash = computeHash(hashInputOf({ ...entry, userId, previousHash }), this.fipsMode);

    const id = randomUUID();
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO audit_entries (id, user_id, action, resource, details, timestamp, previous_hash, entry_hash, timestamp_str, resource_kind, resource_id, organization_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${ORGANIZATION_OF_ENTRY_SQL})
    `).run(id, userId, entry.action, entry.resource, entry.details, now, previousHash, entryHash, now, entry.resourceKind, entry.resourceId, entry.organizationId ?? null, userId);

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

  /**
   * Re-hashes every entry of every organization, in chain order, and reports
   * the first that breaks the chain. Cost grows with the whole log; request
   * paths use {@link verifyCurrentHead}, which runs this at most once per
   * chain state.
   */
  verify(): AuditVerification {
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

  /**
   * {@link verify}, run once per chain state and answered from memory until
   * the state changes, so a caller repeating it (the public verify route, the
   * report) costs O(1) instead of a scan of the whole log.
   *
   * The state is the chain head (its hash and row), the newest row, and
   * SQLite's `data_version`, which moves whenever another connection commits
   * to the database. So any append or ingest re-verifies, and so does an edit
   * or deletion made outside this process (the way a tampered file is
   * changed). An edit made through this process's own connection that leaves
   * the head alone is seen at the next append; code that can write through
   * that connection could equally rewrite the hashes.
   */
  verifyCurrentHead(): AuditVerification {
    const stateKey = this.verificationStateKey();
    if (this.lastVerification?.stateKey === stateKey) return this.lastVerification.result;
    const result = this.verify();
    this.lastVerification = { stateKey, result };
    return result;
  }

  private verificationStateKey(): string {
    const head = this.getChainState();
    const newest = this.db.prepare('SELECT MAX(rowid) AS rowid FROM audit_entries').get() as { rowid: number | null };
    const dataVersion = this.db.pragma('data_version', { simple: true }) as number;
    return JSON.stringify([head.lastHash, head.lastRowid, newest.rowid, dataVersion]);
  }

  /** The organization an entry is filed under, or null when the entry has none or does not exist. */
  organizationOfEntry(entryId: string): string | null {
    const row = this.db
      .prepare('SELECT organization_id AS organizationId FROM audit_entries WHERE id = ?')
      .get(entryId) as { organizationId: string | null } | undefined;
    return row?.organizationId ?? null;
  }

  /** Return the audit entries of actions taken in one organization, in chain order. */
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
         WHERE ae.organization_id = ?
         ORDER BY ae.rowid ASC`,
      )
      .all(organizationId) as AuditEntry[];
  }

  /**
   * One page of an organization's audit entries in chain (append) order, selected by
   * `filter`, starting after `filter.cursor`. The page holds at most
   * {@link AUDIT_REPORT_PAGE_MAX} entries; `nextCursor` is null on the last page.
   */
  pageForOrganization(organizationId: string, filter: AuditPageFilter): AuditPage {
    const limit = Math.min(Math.max(1, Math.trunc(filter.limit)), AUDIT_REPORT_PAGE_MAX);
    const clauses = ['ae.organization_id = ?', 'ae.rowid > ?'];
    const params: Array<string | number> = [organizationId, filter.cursor ?? 0];
    if (filter.actor !== undefined) { clauses.push('ae.user_id = ?'); params.push(filter.actor); }
    if (filter.resource !== undefined) { clauses.push('ae.resource = ?'); params.push(filter.resource); }
    if (filter.action !== undefined) { clauses.push('ae.action = ?'); params.push(filter.action); }
    if (filter.fromTime !== undefined) { clauses.push('ae.timestamp >= ?'); params.push(filter.fromTime); }
    if (filter.toTime !== undefined) { clauses.push('ae.timestamp <= ?'); params.push(filter.toTime); }
    // One row past the page tells whether another page follows without a count query.
    const rows = this.db
      .prepare(
        `SELECT ae.rowid AS position,
                ae.id,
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
         WHERE ${clauses.join(' AND ')}
         ORDER BY ae.rowid ASC
         LIMIT ?`,
      )
      .all(...params, limit + 1) as Array<AuditEntry & { position: number }>;
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      entries: page.map(({ position: _position, ...entry }) => entry),
      nextCursor: rows.length > limit && last ? encodeAuditCursor(last.position) : null,
    };
  }

  /**
   * One offset page of an organization's audit entries, newest first, optionally narrowed to an
   * exact `resource`, `resourceId` and `action`. Filtering, ordering and paging all happen in SQL, so a request
   * reads at most `offset + limit` matching rows however large the organization's log is.
   */
  recentPageForOrganization(organizationId: string, page: RecentAuditPage): AuditEntry[] {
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
         WHERE ae.organization_id = ?
           AND (? IS NULL OR ae.resource = ?)
           AND (? IS NULL OR ae.resource_id = ?)
           AND (? IS NULL OR ae.action = ?)
         ORDER BY ae.rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(
        organizationId,
        page.resource ?? null, page.resource ?? null,
        page.resourceId ?? null, page.resourceId ?? null,
        page.action ?? null, page.action ?? null,
        page.limit, page.offset,
      ) as AuditEntry[];
  }

  /** Hash of the newest audit entry of an action taken in `organizationId`, or '' when it has none. */
  headForOrganization(organizationId: string): string {
    const row = this.db
      .prepare(
        `SELECT ae.entry_hash AS entryHash
         FROM audit_entries ae
         WHERE ae.organization_id = ?
         ORDER BY ae.rowid DESC
         LIMIT 1`,
      )
      .get(organizationId) as { entryHash: string } | undefined;
    return row?.entryHash ?? '';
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
             (id, user_id, action, resource, details, timestamp, previous_hash, entry_hash, timestamp_str, resource_kind, resource_id, organization_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${ORGANIZATION_OF_ENTRY_SQL})`,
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
          entry.organizationId ?? null,
          entry.userId,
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
