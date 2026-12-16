import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory } from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');

describe('Migration 132 (release canary rule)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = OFF');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR));
  });

  afterEach(() => db.close());

  function insert(window: number | null, segment: string | null): void {
    db.prepare(`INSERT INTO releases (id, capability_id, capability_version, manifest, environment, status, created_by, created_at, updated_at, canary_window_seconds, canary_segment_expr)
      VALUES (?, 'cap', 1, '{}', 'prod', 'canary', 'api', 'now', 'now', ?, ?)`).run(crypto.randomUUID(), window, segment);
  }

  it('leaves an existing release with no window and no segment', () => {
    db.prepare(`INSERT INTO releases (id, capability_id, capability_version, manifest, environment, status, created_by, created_at, updated_at)
      VALUES ('r1', 'cap', 1, '{}', 'prod', 'active', 'api', 'now', 'now')`).run();
    expect(db.prepare('SELECT canary_window_seconds, canary_segment_expr FROM releases').get()).toEqual({ canary_window_seconds: null, canary_segment_expr: null });
  });

  it('accepts a window from one second to thirty days, and nothing outside it', () => {
    expect(() => insert(1, null)).not.toThrow();
    expect(() => insert(2_592_000, null)).not.toThrow();
    expect(() => insert(0, null)).toThrow(/CHECK constraint/);
    expect(() => insert(2_592_001, null)).toThrow(/CHECK constraint/);
  });

  it('accepts a segment source of 1 to 1000 characters', () => {
    expect(() => insert(null, 'user == "a"')).not.toThrow();
    expect(() => insert(null, '')).toThrow(/CHECK constraint/);
    expect(() => insert(null, 'x'.repeat(1001))).toThrow(/CHECK constraint/);
  });
});
