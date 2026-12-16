import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory } from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
const DAY_9 = Date.UTC(2026, 11, 9, 12);
const DAY_10 = Date.UTC(2026, 11, 10, 1);

describe('Migration 135 (cost rollups from the ledger)', () => {
  let db: Database.Database;

  afterEach(() => db.close());

  it('rolls the spend still in cost_ledger up per organization, billed-to and UTC day, and drops hand-posted rows', () => {
    db = new Database(':memory:');
    const all = loadMigrationsFromDirectory(MIGRATIONS_DIR);
    applyMigrations(db, all.filter((migration) => migration.version < 135));
    const book = db.prepare('INSERT INTO cost_ledger (org_id, capability_id, cost_usd, recorded_at, estimated) VALUES (?, ?, ?, ?, ?)');
    book.run('org-a', 'cap-a', 0.25, DAY_9, 0);
    book.run('org-a', 'cap-a', 0.5, DAY_9, 1);
    book.run('org-a', 'intent-planner', 0.125, DAY_10, 0);
    book.run('org-b', 'cap-a', 2, DAY_9, 0);
    db.pragma('foreign_keys = OFF');
    db.prepare(`INSERT INTO capability_cost_rollups (capability_id, day, cost_micros, executions) VALUES ('cap-a', '2026-12-01', 999, 9)`).run();

    applyMigrations(db, all);

    expect(db.prepare('SELECT org_id, capability_id, day, cost_usd, calls FROM capability_cost_rollups ORDER BY org_id, day').all()).toEqual([
      { org_id: 'org-a', capability_id: 'cap-a', day: '2026-12-09', cost_usd: 0.75, calls: 2 },
      { org_id: 'org-a', capability_id: 'intent-planner', day: '2026-12-10', cost_usd: 0.125, calls: 1 },
      { org_id: 'org-b', capability_id: 'cap-a', day: '2026-12-09', cost_usd: 2, calls: 1 },
    ]);
  });

  it('refuses negative spend or calls', () => {
    db = new Database(':memory:');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR));
    const insert = db.prepare("INSERT INTO capability_cost_rollups (org_id, capability_id, day, cost_usd, calls) VALUES ('o', 'c', '2026-12-09', ?, ?)");
    expect(() => insert.run(-0.1, 1)).toThrow(/CHECK constraint/);
    expect(() => insert.run(0.1, -1)).toThrow(/CHECK constraint/);
  });
});
