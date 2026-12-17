import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory } from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');

describe('Migration 140 (canary live scores)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = OFF');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR));
  });

  afterEach(() => db.close());

  function release(id: string, rate: number | null): void {
    db.prepare(`INSERT INTO releases (id, capability_id, capability_version, manifest, environment, status, created_by, created_at, updated_at, canary_live_sample_rate)
      VALUES (?, 'cap', 1, '{}', 'prod', 'canary', 'api', 'now', 'now', ?)`).run(id, rate);
  }

  it('leaves a release with no live sample rate, which reads as the default', () => {
    db.prepare(`INSERT INTO releases (id, capability_id, capability_version, manifest, environment, status, created_by, created_at, updated_at)
      VALUES ('r1', 'cap', 1, '{}', 'prod', 'active', 'api', 'now', 'now')`).run();
    expect(db.prepare('SELECT canary_live_sample_rate FROM releases').get()).toEqual({ canary_live_sample_rate: null });
  });

  it('accepts a sample rate from 0 to 1 and refuses any other', () => {
    release('a', 0);
    release('b', 1);
    release('c', 0.05);
    expect(() => release('d', -0.1)).toThrow(/CHECK constraint/);
    expect(() => release('e', 1.5)).toThrow(/CHECK constraint/);
  });

  it('keeps one score per sampled run, on a known arm and outcome', () => {
    const insert = db.prepare(`INSERT INTO canary_live_scores (id, organization_id, canary_release_id, release_id, arm, execution_job_id, scorer, outcome, reason, cost_usd, scored_at)
      VALUES (?, 'org', 'canary', 'stable', ?, ?, 'deterministic', ?, '', ?, 'now')`);
    insert.run('s1', 'stable', 'job-1', 'pass', 0);
    expect(() => insert.run('s2', 'canary', 'job-1', 'fail', 0)).toThrow(/UNIQUE/);
    expect(() => insert.run('s3', 'shadow', 'job-3', 'pass', 0)).toThrow(/CHECK constraint/);
    expect(() => insert.run('s4', 'canary', 'job-4', 'maybe', 0)).toThrow(/CHECK constraint/);
    expect(() => insert.run('s5', 'canary', 'job-5', 'pass', -1)).toThrow(/CHECK constraint/);
  });
});
