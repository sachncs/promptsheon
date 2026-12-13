import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/index.js';
import { WorkspaceRepo } from '../src/repos/workspace.js';

function createDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  return db;
}

const ORG = 'org-db';

describe('db & WorkspaceRepo', () => {
  let db: Database.Database;
  let repo: WorkspaceRepo;

  beforeEach(async () => {
    db = createDb();
    await runMigrations(db);
    repo = new WorkspaceRepo(db);
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, 'Org', 'org', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')").run(ORG);
  });

  it('runs all migrations', () => {
    const rows = db.prepare('SELECT version, name FROM _migrations ORDER BY version').all() as Array<{
      version: number;
      name: string;
    }>;
    // Count is asserted from the filesystem at test time so the
    // assertion tracks the current migration set automatically.
    const fs = require('node:fs') as typeof import('node:fs');
    const path = require('node:path') as typeof import('node:path');
    const dir = path.join(__dirname, '..', '..', 'shared', 'db', 'migrations');
    const fileCount = fs.readdirSync(dir).filter((f) => f.endsWith('.up.sql')).length;
    expect(rows.length).toBe(fileCount);
    expect(rows[0].name).toBe('001_core_schema.up.sql');
    expect(rows[rows.length - 1].name).toMatch(/^\d{3}_.*\.up\.sql$/);
  });

  it('creates a workspace and finds it by id', () => {
    const created = repo.createInOrg({ name: 'acme', organization: 'ACME Inc' }, ORG);
    expect(created.id).toBeTypeOf('string');
    expect(created.name).toBe('acme');
    expect(created.organization).toBe('ACME Inc');

    const found = repo.findByIdInOrg(created.id, ORG);
    expect(found).not.toBeNull();
    expect(found?.id).toBe(created.id);
    expect(found?.name).toBe('acme');
  });

  it('updates a workspace', () => {
    const created = repo.createInOrg({ name: 'acme' }, ORG);
    const updated = repo.updateInOrg(created.id, ORG, { name: 'acme-renamed', organization: 'NewCo' });

    expect(updated).not.toBeNull();
    if (!updated) throw new Error('update returned no workspace');
    expect(updated.id).toBe(created.id);
    expect(updated.name).toBe('acme-renamed');
    expect(updated.organization).toBe('NewCo');
    expect(updated.updatedAt >= created.updatedAt).toBe(true);

    const refetched = repo.findByIdInOrg(created.id, ORG);
    expect(refetched?.name).toBe('acme-renamed');
    expect(refetched?.organization).toBe('NewCo');
  });

  it('deletes a workspace', () => {
    const created = repo.createInOrg({ name: 'doomed' }, ORG);
    expect(repo.findByIdInOrg(created.id, ORG)).not.toBeNull();

    repo.deleteInOrg(created.id, ORG);
    expect(repo.findByIdInOrg(created.id, ORG)).toBeFalsy();
  });
});
