import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory } from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
const STARTED = '2026-12-16T09:00:00.000Z';

/** A capability of an organization with a release, a dataset and a suite, as rows. */
function seed(db: Database.Database): void {
  const enforced = db.pragma('foreign_keys', { simple: true });
  db.pragma('foreign_keys = OFF');
  db.prepare("INSERT INTO users (id, email, name, role, created_at, updated_at, org_id) VALUES ('u-1', 'u@x.test', 'U', 'admin', ?, ?, 'org-1')").run(STARTED, STARTED);
  db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-1', 'Org', 'org', ?, ?)").run(STARTED, STARTED);
  db.prepare("INSERT INTO workspaces (id, name, org_id, created_at, updated_at) VALUES ('ws-1', 'Ws', 'org-1', ?, ?)").run(STARTED, STARTED);
  db.prepare("INSERT INTO projects (id, workspace_id, name, created_at, updated_at) VALUES ('p-1', 'ws-1', 'P', ?, ?)").run(STARTED, STARTED);
  db.prepare("INSERT INTO capabilities (id, project_id, name, created_at, updated_at) VALUES ('c-1', 'p-1', 'C', ?, ?)").run(STARTED, STARTED);
  db.prepare(`INSERT INTO releases (id, capability_id, capability_version, manifest, environment, status, created_at, created_by)
    VALUES ('r-1', 'c-1', 1, '{}', 'dev', 'draft', ?, 'u-1')`).run(STARTED);
  db.prepare("INSERT INTO datasets (id, capability_id, name, created_at, updated_at) VALUES ('d-1', 'c-1', 'first', ?, ?)").run(STARTED, STARTED);
  db.prepare(`INSERT INTO eval_suites (id, capability_id, name, current_version, pass_threshold, borderline_band, created_by, created_at, updated_at)
    VALUES ('s-1', 'c-1', 'Suite', 1, 0.9, 0.05, 'u-1', ?, ?)`).run(STARTED, STARTED);
  db.prepare(`INSERT INTO eval_suite_versions (id, suite_id, version, grader_config, pass_threshold, borderline_band, k, n, created_by, created_at)
    VALUES ('sv-1', 's-1', 1, '[]', 0.9, 0.05, 1, 1, 'u-1', ?)`).run(STARTED);
  db.pragma(`foreign_keys = ${enforced === 1 ? 'ON' : 'OFF'}`);
}

describe('Migration 137 (suite dataset runs)', () => {
  let db: Database.Database;

  afterEach(() => db.close());

  it('keeps every eval run and its results across the rebuild, with no suite', () => {
    db = new Database(':memory:');
    const all = loadMigrationsFromDirectory(MIGRATIONS_DIR);
    applyMigrations(db, all.filter((migration) => migration.version < 137));
    seed(db);
    db.prepare(`INSERT INTO eval_runs (id, release_id, dataset_id, scorer, score, passed, failed, total, status, started_at, source, evaluation_id, fresh_start_reason)
      VALUES ('run-1', 'r-1', 'd-1', 'deterministic', 1, 1, 0, 1, 'passed', ?, 'release', 'ev-1', 'why')`).run(STARTED);
    db.prepare("INSERT INTO eval_results (id, run_id, case_id, seq, passed, actual, error, latency_ms) VALUES ('res-1', 'run-1', NULL, 0, 1, 'hi', '', 3)").run();

    applyMigrations(db, all);

    expect(db.prepare('SELECT id, source, status, evaluation_id, fresh_start_reason, suite_id, suite_version_id FROM eval_runs').all()).toEqual([
      { id: 'run-1', source: 'release', status: 'passed', evaluation_id: 'ev-1', fresh_start_reason: 'why', suite_id: null, suite_version_id: null },
    ]);
    expect(db.prepare('SELECT id, run_id FROM eval_results').all()).toEqual([{ id: 'res-1', run_id: 'run-1' }]);
    // Results still go with their run.
    db.pragma('foreign_keys = ON');
    db.prepare("DELETE FROM eval_runs WHERE id = 'run-1'").run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM eval_results').get()).toEqual({ n: 0 });
  });

  it("records a suite's datasets and runs graded by a suite, and refuses an unknown source", () => {
    db = new Database(':memory:');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR));
    db.pragma('foreign_keys = ON');
    seed(db);
    db.prepare("INSERT INTO eval_suite_datasets (suite_id, dataset_id, position) VALUES ('s-1', 'd-1', 0)").run();
    db.prepare(`INSERT INTO eval_runs (id, release_id, dataset_id, scorer, status, started_at, source, suite_id, suite_version_id)
      VALUES ('run-s', 'r-1', 'd-1', 'suite v1', 'running', ?, 'suite', 's-1', 'sv-1')`).run(STARTED);
    expect(() => db.prepare(`INSERT INTO eval_runs (id, release_id, dataset_id, scorer, status, started_at, source)
      VALUES ('run-x', 'r-1', 'd-1', 'x', 'running', ?, 'pasted')`).run(STARTED)).toThrow(/CHECK constraint/);
    expect(() => db.prepare("INSERT INTO eval_suite_datasets (suite_id, dataset_id, position) VALUES ('s-1', 'missing', 1)").run()).toThrow(/FOREIGN KEY/);

    // Deleting the dataset drops it from the suite (and its runs, as before).
    db.prepare("DELETE FROM datasets WHERE id = 'd-1'").run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM eval_suite_datasets').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM eval_runs').get()).toEqual({ n: 0 });
  });

  it('keeps a suite run once its suite is deleted, without the suite', () => {
    db = new Database(':memory:');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR));
    db.pragma('foreign_keys = ON');
    seed(db);
    db.prepare(`INSERT INTO eval_runs (id, release_id, dataset_id, scorer, status, started_at, source, suite_id, suite_version_id)
      VALUES ('run-s', 'r-1', 'd-1', 'suite v1', 'passed', ?, 'suite', 's-1', 'sv-1')`).run(STARTED);
    db.prepare("DELETE FROM eval_suites WHERE id = 's-1'").run();
    expect(db.prepare("SELECT source, suite_id, suite_version_id FROM eval_runs WHERE id = 'run-s'").get()).toEqual({ source: 'suite', suite_id: null, suite_version_id: null });
  });
});
