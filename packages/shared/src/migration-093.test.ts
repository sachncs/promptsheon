import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory } from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
const AT = '2026-12-11T00:00:00.000Z';
const HASH = 'a'.repeat(64);

describe('Migration 093 (intent plans)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR));
    db.prepare('INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('org', 'Org', 'org', AT, AT);
    db.prepare("INSERT INTO workspaces (id, org_id, name, organization, created_at, updated_at) VALUES ('ws', 'org', 'WS', '', ?, ?)").run(AT, AT);
    db.prepare(`INSERT INTO intents (id, org_id, workspace_id, request, created_by, head_seq, confirmed_seq, created_at, updated_at)
      VALUES ('i1', 'org', 'ws', 'sort emails', 'user', 1, 1, ?, ?)`).run(AT, AT);
    db.prepare(`INSERT INTO intent_versions (intent_id, seq, hash, spec_json, restatement, questions_json, cause, created_by, created_at)
      VALUES ('i1', 1, ?, '{}', 'r', '[]', 'elicited', 'user', ?)`).run(HASH, AT);
  });

  afterEach(() => db.close());

  const plan = (seq: number, hash = HASH) =>
    db.prepare(`INSERT INTO intent_plans (intent_id, seq, intent_hash, plan_json, created_by, created_at)
      VALUES ('i1', ?, ?, '{}', 'user', ?)`).run(seq, hash, AT);

  it('stores one plan per existing intent version, with a full hash', () => {
    expect(() => plan(1, 'short')).toThrow(/CHECK constraint/);
    expect(() => plan(1)).not.toThrow();
    expect(() => plan(1)).toThrow(/UNIQUE constraint/);
    expect(() => plan(2)).toThrow(/FOREIGN KEY constraint/);
  });

  it('deletes plans with their intent', () => {
    plan(1);
    db.prepare("DELETE FROM intents WHERE id = 'i1'").run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM intent_plans').get()).toEqual({ n: 0 });
  });
});
