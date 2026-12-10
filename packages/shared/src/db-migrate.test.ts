import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { applyMigrations, type MigrationSql } from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
const NOW = '2026-01-01T00:00:00Z';

function loadMigrations(): MigrationSql[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith('.up.sql'))
    .map((file) => ({
      version: Number.parseInt(file.slice(0, 3), 10),
      name: file,
      up: readFileSync(join(MIGRATIONS_DIR, file), 'utf-8'),
    }))
    .sort((a, b) => a.version - b.version);
}

function migrationsBefore(version: number): MigrationSql[] {
  return loadMigrations().filter((m) => m.version < version);
}

function count(db: Database.Database, table: string): number {
  return (db.prepare(`SELECT count(*) AS c FROM ${table}`).get() as { c: number }).c;
}

function appliedVersions(db: Database.Database): number[] {
  return (db.prepare('SELECT version FROM _migrations ORDER BY version').all() as Array<{ version: number }>)
    .map((row) => row.version);
}

describe('applyMigrations with foreign-key-disabling migrations', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
  });

  afterEach(() => db.close());

  it('keeps the child rows of tables that migrations rebuild', () => {
    applyMigrations(db, migrationsBefore(34));
    db.exec(`
      INSERT INTO users (id, email, name, created_at, updated_at) VALUES ('user-1', 'u@example.com', 'U', '${NOW}', '${NOW}');
      INSERT INTO workspaces (id, name, created_at, updated_at) VALUES ('ws-1', 'W', '${NOW}', '${NOW}');
      INSERT INTO projects (id, workspace_id, name, created_at, updated_at) VALUES ('project-1', 'ws-1', 'P', '${NOW}', '${NOW}');
      INSERT INTO capabilities (id, project_id, name, created_at, updated_at) VALUES ('cap-1', 'project-1', 'C', '${NOW}', '${NOW}');
      INSERT INTO releases (id, capability_id, capability_version, environment, created_at) VALUES ('release-1', 'cap-1', 1, 'dev', '${NOW}');
      INSERT INTO approvals (release_id, updated_at) VALUES ('release-1', '${NOW}');
      INSERT INTO schedules (id, workspace_id, release_id, kind, next_fire_at, created_at) VALUES ('schedule-1', 'ws-1', 'release-1', 'cron', '${NOW}', '${NOW}');
      INSERT INTO datasets (id, capability_id, name, created_at, updated_at) VALUES ('dataset-1', 'cap-1', 'D', '${NOW}', '${NOW}');
      INSERT INTO eval_runs (id, release_id, dataset_id, scorer, started_at) VALUES ('run-1', 'release-1', 'dataset-1', 'exact', '${NOW}');
    `);

    applyMigrations(db, migrationsBefore(44));
    db.exec(`
      INSERT INTO manifest_dag (id, capability_id, version, manifest_hash, manifest_json, created_at) VALUES ('manifest-1', 'cap-1', 1, 'hash-1', '{}', '${NOW}');
      INSERT INTO manifest_nodes (id, manifest_id, node_id) VALUES ('node-1', 'manifest-1', 'n1');
      INSERT INTO manifest_edges (id, manifest_id, from_node, to_node) VALUES ('edge-1', 'manifest-1', 'n1', 'n1');
      INSERT INTO manifest_approvals (id, manifest_id, user_id, vote, created_at) VALUES ('vote-1', 'manifest-1', 'user-1', 'approve', '${NOW}');
    `);

    applyMigrations(db, migrationsBefore(47));
    db.exec(`
      INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-1', 'O', 'o', '${NOW}', '${NOW}');
      INSERT INTO teams (id, org_id, name, created_at) VALUES ('team-1', 'org-1', 'T', '${NOW}');
      INSERT INTO team_members (team_id, user_id, joined_at) VALUES ('team-1', 'user-1', '${NOW}');
    `);

    applyMigrations(db, loadMigrations());

    for (const table of ['releases', 'approvals', 'schedules', 'eval_runs', 'manifest_dag', 'manifest_nodes',
      'manifest_edges', 'manifest_approvals', 'teams', 'team_members']) {
      expect({ table, rows: count(db, table) }).toEqual({ table, rows: 1 });
    }
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('rolls back a migration that leaves orphaned rows and restores foreign key enforcement', () => {
    const base: MigrationSql = {
      version: 1,
      name: '001_base.up.sql',
      up: `CREATE TABLE parent (id TEXT PRIMARY KEY);
        CREATE TABLE child (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES parent(id));
        INSERT INTO parent VALUES ('p');
        INSERT INTO child VALUES ('c', 'p');`,
    };
    const orphaning: MigrationSql = {
      version: 2,
      name: '002_orphan.up.sql',
      up: `PRAGMA foreign_keys = OFF;
        DROP TABLE parent;
        CREATE TABLE parent (id TEXT PRIMARY KEY);
        PRAGMA foreign_keys = ON;`,
    };

    expect(() => applyMigrations(db, [base, orphaning])).toThrow(/migration 2.*foreign key violations.*child/);

    expect(appliedVersions(db)).toEqual([1]);
    expect(count(db, 'child')).toBe(1);
    expect(count(db, 'parent')).toBe(1);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('leaves foreign key enforcement off when the caller opened the database with it off', () => {
    db.pragma('foreign_keys = OFF');

    applyMigrations(db, loadMigrations());

    expect(db.pragma('foreign_keys', { simple: true })).toBe(0);
  });
});
