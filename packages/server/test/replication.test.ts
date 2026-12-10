import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { applyMigrations } from '@promptsheon/shared';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FileTarget, LagTracker, type AuditFrame } from '../src/replication/targets.js';
import { computeHash } from '../src/audit/chain.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, '..', '..', 'shared', 'db', 'migrations');

function loadAllMigrations() {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.up.sql'))
    .map((f) => {
      const version = parseInt(f.split('_')[0], 10);
      const up = readFileSync(join(MIGRATIONS_DIR, f), 'utf-8');
      return { version, name: f, up };
    })
    .filter((m) => m.version !== 0)
    .sort((a, b) => a.version - b.version);
}

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applyMigrations(db, loadAllMigrations());
  // audit_entries has user_id FK → users.id; seed the system user
  // (created by migration 005 but in-memory tests don't run
  // 005 cleanly without workspace data).
  db.prepare(
    `INSERT OR IGNORE INTO users (id, email, name, role, created_at, updated_at)
     VALUES ('u1', 'u1@example.com', 'User 1', 'admin', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
  ).run();
  return db;
}

/** Builds `count` frames that chain from the genesis entry exactly as a primary would emit them. */
function chainedFrames(count: number, action = 'noop'): AuditFrame[] {
  const frames: AuditFrame[] = [];
  let previousHash = '';
  for (let rowid = 1; rowid <= count; rowid += 1) {
    const details = JSON.stringify({ rowid });
    const entryHash = computeHash(
      JSON.stringify({ userId: 'u1', action, resource: 'res-1', details, previousHash }),
      false,
    );
    frames.push({
      rowid,
      previousHash,
      entry: {
        id: `entry-${rowid}`,
        userId: 'u1',
        action,
        resource: 'res-1',
        resourceKind: 'test',
        resourceId: 'r-1',
        details,
        timestamp: '2026-01-01T00:00:00Z',
        entryHash,
      },
    });
    previousHash = entryHash;
  }
  return frames;
}

describe('FileTarget', () => {
  let replica: Database.Database;
  let target: FileTarget;

  beforeEach(() => {
    replica = makeDb();
    target = new FileTarget(replica);
  });

  it('ships a frame and updates last_rowid', async () => {
    const [frame] = chainedFrames(1, 'create');
    await target.ship(frame!);
    expect(await target.lastRowid()).toBe(1);
    const row = replica
      .prepare('SELECT last_hash AS lastHash FROM audit_chain_state WHERE id = 0')
      .get() as { lastHash: string };
    expect(row.lastHash).toBe(frame!.entry.entryHash);
  });

  it('is idempotent on retry', async () => {
    const [frame] = chainedFrames(1, 'create');
    await target.ship(frame!);
    await target.ship(frame!);
    expect(await target.lastRowid()).toBe(1);
    const count = (
      replica.prepare('SELECT COUNT(*) AS n FROM audit_entries').get() as { n: number }
    ).n;
    expect(count).toBe(1);
  });

  it('handles a 10k-frame batch within budget', async () => {
    for (const frame of chainedFrames(10_000)) {
      await target.ship(frame);
    }
    expect(await target.lastRowid()).toBe(10_000);
    const count = (
      replica.prepare('SELECT COUNT(*) AS n FROM audit_entries').get() as { n: number }
    ).n;
    expect(count).toBe(10_000);
  });

  it('preserves previous_hash chain across the batch', async () => {
    const frames = chainedFrames(100);
    for (const frame of frames) {
      await target.ship(frame);
    }
    const rows = replica
      .prepare(
        'SELECT rowid AS rowid, previous_hash AS prev, entry_hash AS hash FROM audit_entries ORDER BY rowid ASC',
      )
      .all() as Array<{ rowid: number; prev: string; hash: string }>;
    expect(rows.length).toBe(100);
    expect(rows[0]!.prev).toBe('');
    expect(rows[1]!.prev).toBe(frames[0]!.entry.entryHash);
    expect(rows[99]!.prev).toBe(frames[98]!.entry.entryHash);
    expect(rows[99]!.hash).toBe(frames[99]!.entry.entryHash);
  });
});

describe('LagTracker', () => {
  it('reports zero lag when emitted and applied at the same time', () => {
    const t = new LagTracker();
    t.recordEmitted(1, 1000);
    t.recordApplied(1, 1000);
    expect(t.maxLagMs()).toBe(0);
  });

  it('reports the max lag across many samples', () => {
    const t = new LagTracker();
    t.recordEmitted(1, 1000);
    t.recordApplied(1, 1050);
    t.recordEmitted(2, 2000);
    t.recordApplied(2, 2010);
    t.recordEmitted(3, 3000);
    t.recordApplied(3, 3200);
    expect(t.maxLagMs()).toBe(200);
  });

  it('handles a 10k-frame fixture with bounded lag', () => {
    const t = new LagTracker();
    for (let i = 1; i <= 10_000; i += 1) {
      const emitted = i * 1000;
      const applied = emitted + 5;
      t.recordEmitted(i, emitted);
      t.recordApplied(i, applied);
    }
    expect(t.maxLagMs()).toBe(5);
  });
});