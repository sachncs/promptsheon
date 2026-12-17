import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory } from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');

describe('Migration 139 (user quota per-run cap)', () => {
  let db: Database.Database;

  afterEach(() => db.close());

  it('gives every existing policy the default cap of 25 percent', () => {
    db = new Database(':memory:');
    const all = loadMigrationsFromDirectory(MIGRATIONS_DIR);
    applyMigrations(db, all.filter((migration) => migration.version < 139));
    db.prepare(`INSERT INTO user_quotas (id, organization_id, user_id, label, daily_tokens, created_at, updated_at)
      VALUES ('q1', 'org', 'user', 'existing', 1000, 'now', 'now')`).run();

    applyMigrations(db, all);

    expect(db.prepare('SELECT run_cap_percent FROM user_quotas').get()).toEqual({ run_cap_percent: 25 });
  });

  it('accepts a cap from 1 to 100 percent and refuses any other', () => {
    db = new Database(':memory:');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR));
    const insert = db.prepare(`INSERT INTO user_quotas (id, organization_id, user_id, label, run_cap_percent, created_at, updated_at)
      VALUES (?, 'org', ?, 'cap', ?, 'now', 'now')`);
    insert.run('a', 'u1', 1);
    insert.run('b', 'u2', 100);
    expect(() => insert.run('c', 'u3', 0)).toThrow(/CHECK constraint/);
    expect(() => insert.run('d', 'u4', 101)).toThrow(/CHECK constraint/);
    expect(() => insert.run('e', 'u5', null)).toThrow(/NOT NULL/);
  });
});
