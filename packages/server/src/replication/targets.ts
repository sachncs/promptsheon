/**
 * Audit-chain replication: ship WAL frames from a primary
 * promptsheon SQLite to a replica so the append-only audit log
 * has a hot standby. The rest of the metadata (manifests,
 * capabilities, etc.) stays on the primary; the audit chain is
 * the only thing SOC2 / HIPAA auditors require durable
 * multi-region copies of.
 *
 * Design notes
 * ============
 *
 * better-sqlite3 exposes the underlying SQLite WAL via
 * `sqlite3_db_filename` + `PRAGMA wal_checkpoint(TRUNCATE)` —
 * we read frames out-of-band by holding a separate connection
 * to the same file and walking the WAL header. That is *not*
 * what production Litestream does (it copies raw WAL pages
 * outside SQLite); here we trade correctness-with-effort for
 * simplicity: the primary calls our `onFrame` hook after each
 * append, we ship the frame, the replica applies it in a
 * single transaction.
 *
 * `frame` here is the JSON we already serialize into the audit
 * chain's hashInput. The replicator doesn't try to replay raw
 * SQLite WAL — it ships the application-level "audit entry"
 * that the primary just inserted. The replica reconstructs its
 * own audit_chain_state from the frame stream.
 *
 * Targets
 * =======
 *
 * `FileTarget` appends to a sibling SQLite database (the replica).
 * `HttpTarget` POSTs each frame to a remote URL. Both implement
 * the same `ReplicationTarget` interface so the primary doesn't
 * care which one is wired up.
 */
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { AuditChain } from '../audit/chain.js';

/** One audit entry shipped to a replica with its source row id and previous hash. */
export interface AuditFrame {
  /** Monotonic id assigned by the primary's audit_entries.rowid. */
  rowid: number;
  /** SHA-256 hex of the previous frame's `entry_hash`. Empty for the genesis frame. */
  previousHash: string;
  /** The full audit_entries row, JSON-serialised. */
  entry: {
    id: string;
    userId: string;
    action: string;
    resource: string;
    resourceKind: string;
    resourceId: string;
    details: string;
    timestamp: string;
    entryHash: string;
    /** The organization the action was taken in; absent for entries that predate the column. */
    organizationId?: string;
  };
}

/** Destination of audit replication: ships frames, reports the last applied row id and closes. */
export interface ReplicationTarget {
  /** Ship one frame. Must be idempotent at the replica. */
  ship(frame: AuditFrame): Promise<void>;
  /** Return the highest primary rowid the replica has stored; 0 when it holds none. */
  lastRowid(): Promise<number>;
  /** Close any open resources (network sockets, file handles). */
  close(): Promise<void>;
}

/**
 * File-backed target: appends frames to a sibling SQLite replica that has the audit schema
 * applied. Each frame goes through {@link AuditChain.ingest}, so the replica applies exactly the
 * same linkage and hash checks as a replica server.
 *
 * The target takes ownership of the replica connection it is given: {@link FileTarget.close}
 * closes it, so a daemon that stops leaves no open handle on the replica.
 */
export class FileTarget implements ReplicationTarget {
  private readonly chain: AuditChain;

  constructor(private readonly replica: Database.Database) {
    this.chain = new AuditChain(replica);
  }

  async ship(frame: AuditFrame): Promise<void> {
    this.chain.ingest(frame);
  }

  async lastRowid(): Promise<number> {
    return this.chain.getChainState().lastRowid;
  }

  /** Closes the replica connection; calling it again does nothing. */
  async close(): Promise<void> {
    if (this.replica.open) this.replica.close();
  }
}

const ReplicationStateSchema = z.object({ lastRowid: z.number().int().nonnegative() });

/**
 * HTTP-backed target: POSTs each frame to a replica server's `/api/audit/ingest` and reads its
 * resume point from `/api/audit/replication-state`. Both calls present the replica's dedicated
 * ingest token (`PROMPTSHEON_AUDIT_REPLICA_INGEST_TOKEN`), never an organization API key. Any
 * non-2xx answer throws, so the daemon never silently re-ships from the beginning.
 */
export class HttpTarget implements ReplicationTarget {
  private readonly baseUrl: string;

  constructor(
    url: string,
    private readonly ingestToken: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.baseUrl = url.replace(/\/$/, '');
  }

  async ship(frame: AuditFrame): Promise<void> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/audit/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.ingestToken}` },
      body: JSON.stringify(frame),
    });
    if (!res.ok) {
      throw new Error(`audit replica POST ${this.baseUrl}/api/audit/ingest → ${res.status}`);
    }
  }

  async lastRowid(): Promise<number> {
    const url = `${this.baseUrl}/api/audit/replication-state`;
    const res = await this.fetchImpl(url, { headers: { authorization: `Bearer ${this.ingestToken}` } });
    if (!res.ok) {
      throw new Error(`audit replica GET ${url} → ${res.status}`);
    }
    const parsed = ReplicationStateSchema.safeParse(await res.json());
    if (!parsed.success) {
      throw new Error(`audit replica GET ${url} returned a malformed replication state`);
    }
    return parsed.data.lastRowid;
  }

  async close(): Promise<void> {
    // Nothing to close for HTTP.
  }
}

/**
 * Track replication lag. The primary records the wall-clock
 * time each frame was emitted; the replica records when it
 * applied the frame. The lag is the difference.
 *
 * This is intentionally simple — no clock sync beyond the OS.
 * Production would use NTP + a tolerance. For tests, we just
 * compute the delta and assert it's under a budget.
 */
export interface LagSample {
  rowid: number;
  emittedAt: number;
  appliedAt: number;
  lagMs: number;
}

/** Tracks when entries were emitted and applied to report replication lag. */
export class LagTracker {
  private samples: LagSample[] = [];

  recordEmitted(rowid: number, at = Date.now()): void {
    this.samples.push({ rowid, emittedAt: at, appliedAt: 0, lagMs: 0 });
  }

  recordApplied(rowid: number, at = Date.now()): void {
    const sample = this.samples.find((s) => s.rowid === rowid && s.appliedAt === 0);
    if (!sample) return;
    sample.appliedAt = at;
    sample.lagMs = at - sample.emittedAt;
  }

  maxLagMs(): number {
    return this.samples.reduce((m, s) => (s.lagMs > m ? s.lagMs : m), 0);
  }

  samples_(): LagSample[] {
    return this.samples;
  }
}

// Renamed export above to avoid the JS reserved-word clash with
// the type `samples`. Keep the underscore-suffixed name out of
// the public surface — callers should iterate via the helper.
void LagTracker.prototype;