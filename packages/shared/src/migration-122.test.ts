import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory } from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');

describe('Migration 122 (cost ledger estimated spend)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR));
  });

  afterEach(() => db.close());

  it('books spend as reported unless marked estimated, and accepts only 0 or 1', () => {
    db.prepare('INSERT INTO cost_ledger (org_id, capability_id, cost_usd, recorded_at) VALUES (?, ?, 0.1, 1)').run('org', 'cap');
    expect(db.prepare('SELECT estimated FROM cost_ledger').get()).toEqual({ estimated: 0 });
    const insert = (estimated: number) =>
      db.prepare('INSERT INTO cost_ledger (org_id, capability_id, cost_usd, recorded_at, estimated) VALUES (?, ?, 0.1, 1, ?)').run('org', 'cap', estimated);
    expect(() => insert(1)).not.toThrow();
    expect(() => insert(2)).toThrow(/CHECK constraint/);
  });

  it('keeps a reconciled day\'s estimated share, zero by default and never negative', () => {
    const insert = (day: string, estimated?: number) => db.prepare(`INSERT INTO cost_reconciliations (day, provider, provider_usd, ledger_usd, status, checked_at${estimated === undefined ? '' : ', ledger_estimated_usd'})
      VALUES (?, 'anthropic', 1, 1, 'matched', 'now'${estimated === undefined ? '' : ', ?'})`).run(...(estimated === undefined ? [day] : [day, estimated]));
    insert('2026-12-09');
    expect(db.prepare('SELECT ledger_estimated_usd FROM cost_reconciliations').get()).toEqual({ ledger_estimated_usd: 0 });
    expect(() => insert('2026-12-10', 0.5)).not.toThrow();
    expect(() => insert('2026-12-11', -0.5)).toThrow(/CHECK constraint/);
  });
});
