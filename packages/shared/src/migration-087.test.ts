import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory } from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
const GOAL_EVOLUTION_JOBS_MIGRATION = 87;

describe('Migration 087 (goal-evolution execution jobs)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR).filter((m) => m.version < GOAL_EVOLUTION_JOBS_MIGRATION));
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-a', 'A', 'a', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws-a', 'W', '', 'org-a', '2026-01-01', '2026-01-01')").run();
  });

  afterEach(() => db.close());

  it('keeps agent-specification and manifest-run jobs with their checkpoints', () => {
    db.prepare(`INSERT INTO execution_jobs (id, organization_id, kind, workspace_id, agent_hash, input_hash, input_json, idempotency_key, available_at, created_at)
      VALUES ('spec-1', 'org-a', 'agent-specification', 'ws-a', 'agent', 'i', '{}', 'k1', '2026-01-01', '2026-01-01')`).run();
    db.prepare(`INSERT INTO execution_jobs (id, organization_id, kind, manifest_run_json, input_hash, input_json, idempotency_key, state, available_at, created_at)
      VALUES ('run-1', 'org-a', 'manifest-run', '{"manifestHash":"h"}', 'i', '{}', 'k2', 'completed', '2026-01-01', '2026-01-01')`).run();
    db.prepare("INSERT INTO execution_checkpoints (execution_id, step_id, state, output, created_at) VALUES ('run-1', 'node-a', 'completed', 'out', '2026-01-01')").run();

    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR));

    expect(db.prepare('SELECT id, kind, manifest_run_json, goal_evolution_json, exclusive_key, state FROM execution_jobs ORDER BY id').all()).toEqual([
      { id: 'run-1', kind: 'manifest-run', manifest_run_json: '{"manifestHash":"h"}', goal_evolution_json: null, exclusive_key: null, state: 'completed' },
      { id: 'spec-1', kind: 'agent-specification', manifest_run_json: null, goal_evolution_json: null, exclusive_key: null, state: 'queued' },
    ]);
    expect(db.prepare('SELECT COUNT(*) AS count FROM execution_checkpoints').get()).toEqual({ count: 1 });
  });

  it('admits one unfinished job per organization and exclusive key', () => {
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR));
    const insert = db.prepare(`INSERT INTO execution_jobs (id, organization_id, kind, goal_evolution_json, exclusive_key, input_hash, input_json, idempotency_key, state, available_at, created_at)
      VALUES (?, 'org-a', 'goal-evolution', '{"manifestHash":"h"}', 'goal-evolution:h', 'i', '{}', ?, ?, '2026-01-01', '2026-01-01')`);

    insert.run('evo-1', 'k1', 'failed');
    insert.run('evo-2', 'k2', 'running');
    expect(() => insert.run('evo-3', 'k3', 'queued')).toThrow(/UNIQUE constraint/);
    expect(() => db.prepare(`INSERT INTO execution_jobs (id, organization_id, kind, workspace_id, agent_hash, goal_evolution_json, input_hash, input_json, idempotency_key, available_at, created_at)
      VALUES ('bad', 'org-a', 'goal-evolution', 'ws-a', NULL, '{}', 'i', '{}', 'k4', '2026-01-01', '2026-01-01')`).run()).toThrow(/CHECK constraint/);
  });
});
