import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory } from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
const HEARTBEAT_MIGRATION = 82;

describe('Migration 082 (self-evolve cycle heartbeat)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR).filter((m) => m.version < HEARTBEAT_MIGRATION));
  });

  afterEach(() => db.close());

  it('gives a cycle that was running before the upgrade its start time as its last heartbeat', () => {
    db.prepare(`INSERT INTO self_evolve_cycles (id, org_id, capability_id, trigger, status, release_id, source_hash, started_at)
      VALUES ('cycle-1', 'org-a', 'cap-a', 'manual', 'running', 'release-a', 'hash', 1700000000000)`).run();

    applyMigrations(db, loadMigrationsFromDirectory(MIGRATIONS_DIR));

    expect(db.prepare('SELECT heartbeat_at FROM self_evolve_cycles WHERE id = ?').get('cycle-1')).toEqual({ heartbeat_at: 1700000000000 });
  });
});
