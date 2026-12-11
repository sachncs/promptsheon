import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory } from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');

describe('Migration 091 (cost ledger prompt tokens)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR));
  });

  afterEach(() => db.close());

  const insert = (tokens: [number | null, number | null, number | null]) =>
    db.prepare('INSERT INTO cost_ledger (org_id, capability_id, cost_usd, recorded_at, prompt_tokens, cache_read_tokens, cache_write_tokens) VALUES (?, ?, 0.1, 1, ?, ?, ?)')
      .run('org', 'cap', ...tokens);

  it('accepts a token split, or none for spend booked without usage', () => {
    expect(() => insert([100, 80, 10])).not.toThrow();
    expect(() => insert([null, null, null])).not.toThrow();
  });

  it('rejects negative token counts', () => {
    expect(() => insert([-1, 0, 0])).toThrow(/CHECK constraint/);
    expect(() => insert([1, -1, 0])).toThrow(/CHECK constraint/);
    expect(() => insert([1, 0, -1])).toThrow(/CHECK constraint/);
  });
});
