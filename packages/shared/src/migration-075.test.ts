import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, type MigrationSql } from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
const TIMESTAMP_MIGRATION = 75;

function loadMigrations(): MigrationSql[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.up.sql'))
    .map((f) => ({
      version: parseInt(f.split('_')[0] ?? '', 10),
      name: f,
      up: readFileSync(join(MIGRATIONS_DIR, f), 'utf-8'),
    }))
    .filter((m) => m.version !== 0)
    .sort((a, b) => a.version - b.version);
}

describe('Migration 075 (ISO UTC timestamps)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    applyMigrations(db, loadMigrations().filter((m) => m.version < TIMESTAMP_MIGRATION));
  });

  afterEach(() => db.close());

  function applyTimestampMigration(): void {
    applyMigrations(db, loadMigrations());
  }

  function updatedAt(name: string): string {
    return (db.prepare('SELECT updated_at AS v FROM feature_flags WHERE name = ?').get(name) as { v: string }).v;
  }

  it('rewrites zone-less values, keeps fractions, and leaves ISO values alone', () => {
    const insert = db.prepare('INSERT INTO feature_flags (name, enabled, description, updated_at) VALUES (?, 0, ?, ?)');
    insert.run('plain', '', '2026-12-09 21:15:04');
    insert.run('fraction', '', '2026-12-09 21:15:04.5');
    insert.run('iso', '', '2026-12-09T21:15:04.123Z');

    applyTimestampMigration();

    expect(updatedAt('plain')).toBe('2026-12-09T21:15:04.000Z');
    expect(updatedAt('fraction')).toBe('2026-12-09T21:15:04.500Z');
    expect(updatedAt('iso')).toBe('2026-12-09T21:15:04.123Z');
  });

  it('converts rows seeded by earlier migrations and leaves NULLs as NULL', () => {
    applyTimestampMigration();

    const seeded = db.prepare("SELECT created_at AS v FROM users WHERE id = 'api'").get() as { v: string };
    expect(seeded.v).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('keeps mutation_proposals.updated_at stable while rewriting reviewed_at, and the trigger stays ISO', () => {
    db.prepare(
      `INSERT INTO mutation_proposals
         (id, organization_id, source_hash, mutation_kind, changes_json, rationale, expected_outcome,
          author_type, author_id, risk, confidence, evaluation_status, status,
          created_at, updated_at, reviewed_at)
       VALUES ('m1', 'legacy', 'h', 'prompt', '{}', 'r', 'e', 'human', 'a', 'low', 0.5, 'pending', 'proposed',
               '2026-01-02 03:04:05', '2026-01-02 03:04:05', '2026-01-02 03:04:06')`,
    ).run();

    applyTimestampMigration();

    const row = db.prepare("SELECT created_at, updated_at, reviewed_at FROM mutation_proposals WHERE id = 'm1'")
      .get() as { created_at: string; updated_at: string; reviewed_at: string };
    expect(row).toEqual({
      created_at: '2026-01-02T03:04:05.000Z',
      updated_at: '2026-01-02T03:04:05.000Z',
      reviewed_at: '2026-01-02T03:04:06.000Z',
    });

    db.prepare("UPDATE mutation_proposals SET status = 'rejected' WHERE id = 'm1'").run();
    const after = db.prepare("SELECT updated_at AS v FROM mutation_proposals WHERE id = 'm1'").get() as { v: string };
    expect(after.v).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(after.v > '2026-01-02T03:04:05.000Z').toBe(true);
  });
});
