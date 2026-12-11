import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory } from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
const MANIFEST_RUN_JOBS_MIGRATION = 86;

describe('Migration 086 (manifest-run execution jobs)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR).filter((m) => m.version < MANIFEST_RUN_JOBS_MIGRATION));
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-a', 'A', 'a', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws-a', 'W', '', 'org-a', '2026-01-01', '2026-01-01')").run();
  });

  afterEach(() => db.close());

  it('keeps every existing job, with its checkpoints and attempts, as an agent-specification job', () => {
    db.prepare(`INSERT INTO execution_jobs (id, organization_id, workspace_id, agent_hash, input_hash, input_json, idempotency_key, state, attempts, available_at, created_at, actor_id, error)
      VALUES ('job-1', 'org-a', 'ws-a', 'agent', 'input', '{}', 'key-1', 'failed', 2, '2026-01-01', '2026-01-01', 'user-1', 'boom')`).run();
    db.prepare("INSERT INTO execution_checkpoints (execution_id, step_id, state, output, created_at) VALUES ('job-1', 'node-a', 'completed', 'out', '2026-01-01')").run();
    db.prepare("INSERT INTO execution_attempts (job_id, attempt, worker_id, started_at) VALUES ('job-1', 1, 'w', '2026-01-01')").run();

    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR));

    expect(db.prepare('SELECT kind, workspace_id, agent_hash, manifest_run_json, state, attempts, actor_id, error FROM execution_jobs').all()).toEqual([
      { kind: 'agent-specification', workspace_id: 'ws-a', agent_hash: 'agent', manifest_run_json: null, state: 'failed', attempts: 2, actor_id: 'user-1', error: 'boom' },
    ]);
    // The rebuilt table still owns its children: deleting the job removes them.
    db.prepare("DELETE FROM execution_jobs WHERE id = 'job-1'").run();
    expect(db.prepare('SELECT COUNT(*) AS count FROM execution_checkpoints').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM execution_attempts').get()).toEqual({ count: 0 });
  });

  it('accepts a manifest run without a workspace and refuses a job whose columns do not match its kind', () => {
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR));
    const insert = db.prepare(`INSERT INTO execution_jobs (id, organization_id, kind, workspace_id, agent_hash, manifest_run_json, input_hash, input_json, idempotency_key, available_at, created_at)
      VALUES (?, 'org-a', ?, ?, ?, ?, 'input', '{}', ?, '2026-01-01', '2026-01-01')`);

    insert.run('run-1', 'manifest-run', null, null, '{"manifestHash":"h"}', 'key-1');
    expect(() => insert.run('run-2', 'manifest-run', 'ws-a', null, '{"manifestHash":"h"}', 'key-2')).toThrow(/CHECK constraint/);
    expect(() => insert.run('run-3', 'agent-specification', null, null, null, 'key-3')).toThrow(/CHECK constraint/);
    expect(() => insert.run('run-4', 'agent-specification', 'ws-a', 'agent', '{"manifestHash":"h"}', 'key-4')).toThrow(/CHECK constraint/);
  });
});
