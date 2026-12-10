import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, loadMigrationsFromDirectory, type MigrationSql } from './db-migrate.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');
const MANIFEST_ORGANIZATION_MIGRATION = 79;
const NOW = '2026-01-01T00:00:00Z';

function loadMigrations(): MigrationSql[] {
  return loadMigrationsFromDirectory(MIGRATIONS_DIR);
}

describe('Migration 079 (manifest organization)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadMigrations().filter((m) => m.version < MANIFEST_ORGANIZATION_MIGRATION));
  });

  afterEach(() => db.close());

  function seedOrganization(id: string): void {
    db.prepare('INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, id, id, NOW, NOW);
    db.prepare("INSERT INTO workspaces (id, org_id, name, organization, created_at, updated_at) VALUES (?, ?, 'W', '', ?, ?)").run(`ws-${id}`, id, NOW, NOW);
    db.prepare("INSERT INTO projects (id, workspace_id, name, created_at, updated_at) VALUES (?, ?, 'P', ?, ?)").run(`proj-${id}`, `ws-${id}`, NOW, NOW);
    db.prepare("INSERT INTO capabilities (id, project_id, name, created_at, updated_at) VALUES (?, ?, 'C', ?, ?)").run(`cap-${id}`, `proj-${id}`, NOW, NOW);
  }

  function seedManifest(id: string, capabilityId: string, hash: string): void {
    db.prepare("INSERT INTO manifest_dag (id, capability_id, version, manifest_hash, manifest_json, created_at) VALUES (?, ?, 1, ?, '{}', ?)")
      .run(id, capabilityId, hash, NOW);
  }

  function manifestRow(id: string): unknown {
    return db.prepare('SELECT organization_id, capability_id FROM manifest_dag WHERE id = ?').get(id);
  }

  function tableExists(name: string): boolean {
    return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
  }

  it("assigns each manifest its capability's organization and keeps its approvals", () => {
    seedOrganization('org-a');
    seedOrganization('org-b');
    seedManifest('m-a', 'cap-org-a', 'hash-a');
    seedManifest('m-b', 'cap-org-b', 'hash-b');
    db.prepare("INSERT INTO manifest_approvals (id, manifest_id, user_id, vote, created_at) VALUES ('v-1', 'm-a', 'user-1', 'approve', ?)").run(NOW);

    applyMigrations(db, loadMigrations());

    expect(manifestRow('m-a')).toEqual({ organization_id: 'org-a', capability_id: 'cap-org-a' });
    expect(manifestRow('m-b')).toEqual({ organization_id: 'org-b', capability_id: 'cap-org-b' });
    expect(db.prepare("SELECT manifest_id FROM manifest_approvals WHERE id = 'v-1'").get()).toEqual({ manifest_id: 'm-a' });
    expect(tableExists('manifest_nodes')).toBe(false);
    expect(tableExists('manifest_edges')).toBe(false);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it("gives a draft to the installation's only organization", () => {
    seedOrganization('org-a');
    seedManifest('draft', 'unknown', 'hash-draft');

    applyMigrations(db, loadMigrations());

    expect(manifestRow('draft')).toEqual({ organization_id: 'org-a', capability_id: null });
  });

  it('leaves a draft unowned when the installation has several organizations', () => {
    seedOrganization('org-a');
    seedOrganization('org-b');
    seedManifest('draft', '', 'hash-draft');

    applyMigrations(db, loadMigrations());

    expect(manifestRow('draft')).toEqual({ organization_id: null, capability_id: null });
  });

  it('never assigns an organization that does not exist', () => {
    seedOrganization('org-a');
    seedOrganization('org-b');
    db.prepare("INSERT INTO workspaces (id, org_id, name, organization, created_at, updated_at) VALUES ('ws-gone', 'org-gone', 'W', '', ?, ?)").run(NOW, NOW);
    db.prepare("INSERT INTO projects (id, workspace_id, name, created_at, updated_at) VALUES ('proj-gone', 'ws-gone', 'P', ?, ?)").run(NOW, NOW);
    db.prepare("INSERT INTO capabilities (id, project_id, name, created_at, updated_at) VALUES ('cap-gone', 'proj-gone', 'C', ?, ?)").run(NOW, NOW);
    seedManifest('m-gone', 'cap-gone', 'hash-gone');

    applyMigrations(db, loadMigrations());

    expect(manifestRow('m-gone')).toEqual({ organization_id: null, capability_id: 'cap-gone' });
  });

  it('lets two organizations store identical content, but not one organization twice', () => {
    seedOrganization('org-a');
    seedOrganization('org-b');
    applyMigrations(db, loadMigrations());
    const insert = db.prepare("INSERT INTO manifest_dag (id, organization_id, version, manifest_hash, manifest_json, created_at) VALUES (?, ?, 1, 'same', '{}', ?)");

    insert.run('in-a', 'org-a', NOW);
    insert.run('in-b', 'org-b', NOW);

    expect(() => insert.run('again-in-a', 'org-a', NOW)).toThrow(/UNIQUE/);
  });

  it("keeps goal-evolution state under its manifest's organization and drops state it cannot attribute", () => {
    seedOrganization('org-a');
    seedOrganization('org-b');
    seedManifest('m-a', 'cap-org-a', 'hash-a');
    const insert = db.prepare("INSERT INTO goal_evolution_state (manifest_hash, state_json, updated_at) VALUES (?, '{}', ?)");
    insert.run('hash-a', NOW);
    insert.run('hash-orphan', NOW);

    applyMigrations(db, loadMigrations());

    expect(db.prepare('SELECT organization_id, manifest_hash FROM goal_evolution_state').all()).toEqual([
      { organization_id: 'org-a', manifest_hash: 'hash-a' },
    ]);
  });
});
