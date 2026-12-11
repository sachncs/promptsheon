import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory } from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
const TOOL_CALL_INTENTS_MIGRATION = 89;

describe('Migration 089 (tool call intents)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR).filter((m) => m.version < TOOL_CALL_INTENTS_MIGRATION));
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-a', 'A', 'a', '2026-01-01', '2026-01-01')").run();
    db.prepare(`INSERT INTO execution_jobs (id, organization_id, kind, manifest_run_json, input_hash, input_json, idempotency_key, available_at, created_at)
      VALUES ('run-1', 'org-a', 'manifest-run', '{"manifestHash":"h"}', 'i', '{}', 'k', '2026-01-01', '2026-01-01')`).run();
  });

  afterEach(() => db.close());

  it('keeps existing checkpoints and their cascade, and admits a started tool call', () => {
    db.prepare("INSERT INTO execution_checkpoints (execution_id, step_id, state, output, metadata, created_at) VALUES ('run-1', 'node-a', 'completed', 'out', '{\"costUsd\":1}', '2026-01-01')").run();

    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR));

    expect(db.prepare('SELECT execution_id, step_id, state, output, metadata FROM execution_checkpoints').all()).toEqual([
      { execution_id: 'run-1', step_id: 'node-a', state: 'completed', output: 'out', metadata: '{"costUsd":1}' },
    ]);
    db.prepare("INSERT INTO execution_checkpoints (execution_id, step_id, state, output, created_at) VALUES ('run-1', 'tool:node-a:k', 'started', '', '2026-01-01')").run();
    expect(() => db.prepare("INSERT INTO execution_checkpoints (execution_id, step_id, state, output, created_at) VALUES ('run-1', 'x', 'pending', '', '2026-01-01')").run()).toThrow(/CHECK constraint/);

    db.prepare("DELETE FROM execution_jobs WHERE id = 'run-1'").run();
    expect(db.prepare('SELECT COUNT(*) AS count FROM execution_checkpoints').get()).toEqual({ count: 0 });
  });
});
