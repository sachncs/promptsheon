import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { AuditChain, AuditIngestError, type AuditIngestErrorCode } from '../src/audit/chain.js';
import type { AuditReplicationFrame } from '../src/application/audit-replication-service.js';
import { FileTarget } from '../src/replication/targets.js';
import { buildTestDb } from './helpers/db.js';

interface AuditRow {
  rowid: number;
  id: string;
  user_id: string;
  action: string;
  resource: string;
  details: string;
  previous_hash: string;
  entry_hash: string;
  timestamp_str: string;
  resource_kind: string;
  resource_id: string;
}

function seedUser(db: Database.Database): void {
  db.prepare(
    `INSERT INTO users (id, email, name, role, created_at, updated_at)
     VALUES ('u1', 'u1@example.com', 'User 1', 'admin', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
  ).run();
}

/** Builds the frames a replicator daemon would ship for every row of the primary. */
function framesOf(primary: Database.Database): AuditReplicationFrame[] {
  const rows = primary
    .prepare(
      `SELECT rowid, id, user_id, action, resource, details, previous_hash, entry_hash,
              timestamp_str, resource_kind, resource_id
       FROM audit_entries ORDER BY rowid ASC`,
    )
    .all() as AuditRow[];
  return rows.map((row) => ({
    rowid: row.rowid,
    previousHash: row.previous_hash,
    entry: {
      id: row.id,
      userId: row.user_id,
      action: row.action,
      resource: row.resource,
      details: row.details,
      timestamp: row.timestamp_str,
      entryHash: row.entry_hash,
      resourceKind: row.resource_kind,
      resourceId: row.resource_id,
    },
  }));
}

function appendEntries(chain: AuditChain, count: number): void {
  for (let i = 0; i < count; i += 1) {
    chain.append({
      userId: 'u1',
      action: `action-${i}`,
      resource: 'thing',
      details: JSON.stringify({ i }),
      resourceKind: 'thing',
      resourceId: String(i),
    });
  }
}

function ingestErrorCode(run: () => unknown): AuditIngestErrorCode | undefined {
  try {
    run();
  } catch (err) {
    if (err instanceof AuditIngestError) return err.code;
    throw err;
  }
  return undefined;
}

describe('AuditChain.ingest', () => {
  let primary: Database.Database;
  let replica: Database.Database;
  let primaryChain: AuditChain;
  let replicaChain: AuditChain;

  beforeEach(() => {
    primary = buildTestDb();
    replica = buildTestDb();
    seedUser(primary);
    seedUser(replica);
    primaryChain = new AuditChain(primary);
    replicaChain = new AuditChain(replica);
  });

  afterEach(() => {
    primary.close();
    replica.close();
  });

  it('accepts frames produced by a primary append and keeps the replica chain valid', () => {
    appendEntries(primaryChain, 3);
    const frames = framesOf(primary);

    for (const frame of frames) {
      expect(replicaChain.ingest(frame)).toEqual({ duplicate: false });
    }

    expect(replicaChain.verify()).toEqual({ valid: true });
    expect(replicaChain.getChainState()).toEqual({
      lastHash: frames[2]!.entry.entryHash,
      lastRowid: frames[2]!.rowid,
    });
  });

  it('rejects a frame whose entryHash does not match its content', () => {
    appendEntries(primaryChain, 1);
    const [frame] = framesOf(primary);
    const forged = { ...frame!, entry: { ...frame!.entry, action: 'forged.action' } };

    expect(ingestErrorCode(() => replicaChain.ingest(forged))).toBe('HASH_MISMATCH');
    expect(replicaChain.getChainState()).toEqual({ lastHash: '', lastRowid: 0 });
    expect(replica.prepare('SELECT COUNT(*) AS n FROM audit_entries').get()).toEqual({ n: 0 });
    expect(replicaChain.verify()).toEqual({ valid: true });
  });

  it('rejects a frame whose previousHash is not the replica head', () => {
    appendEntries(primaryChain, 2);
    const [, second] = framesOf(primary);

    expect(ingestErrorCode(() => replicaChain.ingest(second!))).toBe('CHAIN_MISMATCH');
    expect(replicaChain.getChainState()).toEqual({ lastHash: '', lastRowid: 0 });
  });

  it('rejects a frame whose rowid does not advance past the replica head', () => {
    appendEntries(primaryChain, 2);
    const [first, second] = framesOf(primary);
    replicaChain.ingest(first!);

    const rewound = { ...second!, rowid: first!.rowid };
    expect(ingestErrorCode(() => replicaChain.ingest(rewound))).toBe('CHAIN_MISMATCH');
  });

  it('replays an identical frame as a duplicate without changing the head', () => {
    appendEntries(primaryChain, 2);
    const [first, second] = framesOf(primary);
    replicaChain.ingest(first!);
    replicaChain.ingest(second!);

    expect(replicaChain.ingest(first!)).toEqual({ duplicate: true });
    expect(replicaChain.getChainState().lastRowid).toBe(second!.rowid);
  });

  it('rejects a frame that reuses a stored id with different content', () => {
    appendEntries(primaryChain, 1);
    const [frame] = framesOf(primary);
    replicaChain.ingest(frame!);

    const conflicting = { ...frame!, entry: { ...frame!.entry, entryHash: 'f'.repeat(64) } };
    expect(ingestErrorCode(() => replicaChain.ingest(conflicting))).toBe('CONFLICT');
  });

  it('rejects a frame authored by a user the replica does not know', () => {
    primary.prepare(
      `INSERT INTO users (id, email, name, role, created_at, updated_at)
       VALUES ('u-primary-only', 'p@example.com', 'P', 'admin', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    ).run();
    primaryChain.append({
      userId: 'u-primary-only', action: 'a', resource: 'r', details: '{}', resourceKind: 'r', resourceId: '1',
    });
    const [frame] = framesOf(primary);

    expect(ingestErrorCode(() => replicaChain.ingest(frame!))).toBe('UNKNOWN_USER');
    expect(replicaChain.getChainState()).toEqual({ lastHash: '', lastRowid: 0 });
  });
});

describe('FileTarget', () => {
  it('ships a primary chain into a replica that then verifies', async () => {
    const primary = buildTestDb();
    const replica = buildTestDb();
    seedUser(primary);
    seedUser(replica);
    appendEntries(new AuditChain(primary), 3);
    const target = new FileTarget(replica);

    for (const frame of framesOf(primary)) await target.ship(frame);

    expect(await target.lastRowid()).toBe(3);
    expect(new AuditChain(replica).verify()).toEqual({ valid: true });
    primary.close();
    replica.close();
  });

  it('refuses a forged frame instead of writing it to the replica', async () => {
    const primary = buildTestDb();
    const replica = buildTestDb();
    seedUser(primary);
    seedUser(replica);
    appendEntries(new AuditChain(primary), 1);
    const [frame] = framesOf(primary);
    const target = new FileTarget(replica);

    await expect(
      target.ship({ ...frame!, entry: { ...frame!.entry, details: '{"forged":true}' } }),
    ).rejects.toBeInstanceOf(AuditIngestError);
    expect(await target.lastRowid()).toBe(0);
    primary.close();
    replica.close();
  });
});
