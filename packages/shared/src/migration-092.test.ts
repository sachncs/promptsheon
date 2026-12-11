import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory } from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
const AT = '2026-12-11T00:00:00.000Z';
const HASH = 'a'.repeat(64);

describe('Migration 092 (intents)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR));
    db.prepare('INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('org', 'Org', 'org', AT, AT);
    db.prepare("INSERT INTO workspaces (id, org_id, name, organization, created_at, updated_at) VALUES ('ws', 'org', 'WS', '', ?, ?)").run(AT, AT);
  });

  afterEach(() => db.close());

  const intent = (id: string, headSeq: number, confirmedSeq: number | null) =>
    db.prepare(`INSERT INTO intents (id, org_id, workspace_id, request, created_by, head_seq, confirmed_seq, created_at, updated_at)
      VALUES (?, 'org', 'ws', 'sort emails', 'user', ?, ?, ?, ?)`).run(id, headSeq, confirmedSeq, AT, AT);
  const version = (intentId: string, seq: number, cause: string, hash = HASH) =>
    db.prepare(`INSERT INTO intent_versions (intent_id, seq, hash, spec_json, restatement, questions_json, cause, created_by, created_at)
      VALUES (?, ?, ?, '{}', 'r', '[]', ?, 'user', ?)`).run(intentId, seq, hash, cause, AT);

  it('keeps a version history and allows confirming any version up to the head', () => {
    intent('i1', 2, 2);
    version('i1', 1, 'elicited');
    // A spec can recur, so a repeated hash is a new version, not a conflict.
    expect(() => version('i1', 2, 'answered')).not.toThrow();
    expect(() => version('i1', 2, 'answered')).toThrow(/UNIQUE constraint/);
  });

  it('refuses a confirmed version past the head, an unknown cause and a malformed hash', () => {
    expect(() => intent('i2', 1, 2)).toThrow(/CHECK constraint/);
    intent('i3', 1, null);
    expect(() => version('i3', 1, 'guessed')).toThrow(/CHECK constraint/);
    expect(() => version('i3', 1, 'elicited', 'short')).toThrow(/CHECK constraint/);
  });

  it('deletes intents and their history with their workspace', () => {
    intent('i4', 1, null);
    version('i4', 1, 'elicited');
    db.prepare("DELETE FROM workspaces WHERE id = 'ws'").run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM intents').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM intent_versions').get()).toEqual({ n: 0 });
  });
});
