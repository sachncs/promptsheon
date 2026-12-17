import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory } from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
const STAMP = '2026-12-17T00:00:00Z';

describe('Migration 138 (capability repository bindings)', () => {
  let db: Database.Database;

  afterEach(() => db.close());

  /** A migrated database with two capabilities (the first with one version) and one repository in one workspace. */
  function seeded(): Database.Database {
    const migrated = new Database(':memory:');
    migrated.pragma('foreign_keys = ON');
    applyMigrations(migrated, loadMigrationsFromDirectory(MIGRATIONS_DIR));
    migrated.prepare('INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('org-1', 'Org', 'org', STAMP, STAMP);
    migrated.prepare(`INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws-1', 'ws', '', 'org-1', ?, ?)`).run(STAMP, STAMP);
    migrated.prepare(`INSERT INTO projects (id, workspace_id, name, created_at, updated_at) VALUES ('proj-1', 'ws-1', 'p', ?, ?)`).run(STAMP, STAMP);
    migrated.prepare(`INSERT INTO capabilities (id, project_id, name, created_at, updated_at) VALUES ('cap-1', 'proj-1', 'c', ?, ?)`).run(STAMP, STAMP);
    migrated.prepare(`INSERT INTO capabilities (id, project_id, name, created_at, updated_at) VALUES ('cap-2', 'proj-1', 'd', ?, ?)`).run(STAMP, STAMP);
    migrated.prepare(`INSERT INTO capability_versions (id, capability_id, version, created_at) VALUES ('ver-1', 'cap-1', 1, ?)`).run(STAMP);
    migrated.prepare(
      `INSERT INTO repositories (id, workspace_id, name, slug, created_at, updated_at) VALUES ('repo-1', 'ws-1', 'r', 'r', ?, ?)`,
    ).run(STAMP, STAMP);
    return migrated;
  }

  const bind = (target: Database.Database, capabilityId: string, path: string, versionId: string | null = null) =>
    target.prepare(
      `INSERT INTO capability_repo_bindings (capability_id, repository_id, branch, path, created_by, created_at, last_synced_version_id)
       VALUES (?, 'repo-1', 'main', ?, 'user-1', ?, ?)`,
    ).run(capabilityId, path, STAMP, versionId);

  it('keeps one binding per capability and one capability per repository path', () => {
    db = seeded();
    bind(db, 'cap-1', 'agents/a.json');
    expect(() => bind(db, 'cap-1', 'agents/b.json')).toThrow(/UNIQUE|PRIMARY KEY/);
    expect(() => bind(db, 'cap-2', 'agents/a.json')).toThrow(/UNIQUE/);
    bind(db, 'cap-2', 'agents/b.json');
  });

  it('refuses an empty branch or path', () => {
    db = seeded();
    expect(() => bind(db, 'cap-1', '')).toThrow(/CHECK constraint/);
    expect(() => db.prepare(
      `INSERT INTO capability_repo_bindings (capability_id, repository_id, branch, path, created_by, created_at) VALUES ('cap-1', 'repo-1', '', 'a', 'u', ?)`,
    ).run(STAMP)).toThrow(/CHECK constraint/);
  });

  it('drops the binding with its capability, and forgets the synced version when that version goes', () => {
    db = seeded();
    bind(db, 'cap-1', 'agents/a.json', 'ver-1');
    db.prepare(`DELETE FROM capability_versions WHERE id = 'ver-1'`).run();
    expect(db.prepare(`SELECT last_synced_version_id FROM capability_repo_bindings WHERE capability_id = 'cap-1'`).get()).toEqual({ last_synced_version_id: null });
    db.prepare(`DELETE FROM capabilities WHERE id = 'cap-1'`).run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM capability_repo_bindings').get()).toEqual({ n: 0 });
  });

  it('records where a version came from, and leaves existing versions without a source', () => {
    db = seeded();
    expect(db.prepare(`SELECT source_repository_id, source_commit_oid, source_path FROM capability_versions WHERE id = 'ver-1'`).get())
      .toEqual({ source_repository_id: null, source_commit_oid: null, source_path: null });
    db.prepare(
      `INSERT INTO capability_versions (id, capability_id, version, created_at, source_repository_id, source_commit_oid, source_path)
       VALUES ('ver-2', 'cap-1', 2, ?, 'repo-1', ?, 'agents/a.json')`,
    ).run(STAMP, 'c'.repeat(64));
    expect(() => db.prepare(
      `INSERT INTO capability_versions (id, capability_id, version, created_at, source_repository_id) VALUES ('ver-3', 'cap-1', 3, ?, 'no-such-repo')`,
    ).run(STAMP)).toThrow(/FOREIGN KEY/);
  });
});
