import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory } from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
const AT = '2026-12-17T00:00:00.000Z';

describe('Migration 136 (capability version settings)', () => {
  let db: Database.Database;
  let insert: Database.Statement;

  beforeEach(() => {
    db = new Database(':memory:');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR).filter((migration) => migration.version <= 136));
    // Only the version and its organization matter here, so the capability chain above them is left out.
    db.pragma('foreign_keys = OFF');
    db.prepare(`INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-a', 'A', 'a', ?, ?)`).run(AT, AT);
    db.prepare(`INSERT INTO capability_versions (id, capability_id, version, created_at) VALUES ('cv-1', 'cap-1', 1, ?)`).run(AT);
    db.pragma('foreign_keys = ON');
    insert = db.prepare(`INSERT INTO capability_version_settings (capability_version_id, organization_id, key, position, name, description, secret, value)
      VALUES ('cv-1', 'org-a', ?, ?, ?, '', ?, ?)`);
  });

  afterEach(() => db.close());

  it('keeps each declared setting of a version once, in order, with its value or none', () => {
    insert.run('go-live-cutoff', 0, 'Go-live cutoff', 0, '2026-12-01T00:00:00Z');
    insert.run('feed-token', 1, 'Feed token', 1, null);
    insert.run('region', 2, 'Region', 0, null);
    expect(db.prepare('SELECT key, secret, value FROM capability_version_settings ORDER BY position').all()).toEqual([
      { key: 'go-live-cutoff', secret: 0, value: '2026-12-01T00:00:00Z' },
      { key: 'feed-token', secret: 1, value: null },
      { key: 'region', secret: 0, value: null },
    ]);
    expect(() => insert.run('go-live-cutoff', 3, 'Again', 0, null)).toThrow(/UNIQUE constraint/);
    expect(() => insert.run('other', 0, 'Same position', 0, null)).toThrow(/UNIQUE constraint/);
  });

  it('never stores the value of a secret setting, nor an empty value', () => {
    expect(() => insert.run('feed-token', 0, 'Feed token', 1, 'plain text')).toThrow(/CHECK constraint/);
    expect(() => insert.run('region', 0, 'Region', 0, '')).toThrow(/CHECK constraint/);
    expect(() => insert.run('', 0, 'No key', 0, null)).toThrow(/CHECK constraint/);
    expect(() => insert.run('flag', 0, 'Flag', 2, null)).toThrow(/CHECK constraint/);
  });

  it('removes a version\'s settings with the version, and refuses an unknown version', () => {
    insert.run('go-live-cutoff', 0, 'Go-live cutoff', 0, '2026-12-01T00:00:00Z');
    db.prepare(`DELETE FROM capability_versions WHERE id = 'cv-1'`).run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM capability_version_settings').get()).toEqual({ n: 0 });
    expect(() => insert.run('go-live-cutoff', 0, 'Go-live cutoff', 0, null)).toThrow(/FOREIGN KEY constraint/);
  });
});
