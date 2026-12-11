import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory } from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');

describe('Migration 090 (cost reconciliations)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR));
  });

  afterEach(() => db.close());

  const insert = (day: string, status = 'matched', providerUsd = 1) =>
    db.prepare("INSERT INTO cost_reconciliations (day, provider, provider_usd, ledger_usd, status, checked_at) VALUES (?, 'anthropic', ?, 1, ?, '2026-12-11T00:00:00Z')")
      .run(day, providerUsd, status);

  it('keeps one row per day', () => {
    insert('2026-12-09');
    expect(() => insert('2026-12-09')).toThrow(/UNIQUE|PRIMARY KEY/);
  });

  it('rejects a malformed day, an unknown status and a negative cost', () => {
    expect(() => insert('09-12-2026')).toThrow(/CHECK constraint/);
    expect(() => insert('2026-12-08', 'pending')).toThrow(/CHECK constraint/);
    expect(() => insert('2026-12-07', 'matched', -1)).toThrow(/CHECK constraint/);
  });
});
