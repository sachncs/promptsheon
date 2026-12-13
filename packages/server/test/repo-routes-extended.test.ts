import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { applyMigrations } from '@promptsheon/shared';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkspaceRepo } from '../src/repos/workspace.js';
import { ProjectRepo } from '../src/repos/project.js';
import { CapabilityRepo } from '../src/repos/capability.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, '..', '..', 'shared', 'db', 'migrations');

function loadAllMigrations() {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.up.sql'))
    .map((f) => {
      const version = parseInt(f.split('_')[0], 10);
      const up = readFileSync(join(MIGRATIONS_DIR, f), 'utf-8');
      return { version, name: f, up };
    })
    .filter((m) => m.version !== 0)
    .sort((a, b) => a.version - b.version);
}

function openDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applyMigrations(db, loadAllMigrations());
  return db;
}

describe('workspace repo coverage', () => {
  it('creates, finds, lists, updates, and deletes a workspace in its organization', () => {
    const db = openDb();
    const orgId = '00000000-0000-4000-8000-000000000001';
    db.prepare(
      `INSERT INTO orgs (id,name,slug,created_at,updated_at) VALUES (?, 'Org','o',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    ).run(orgId);
    const repo = new WorkspaceRepo(db);
    const ws = repo.createInOrg({ name: 'MyWS', organization: 'OrgA' }, orgId);
    expect(ws.name).toBe('MyWS');
    expect(repo.findByIdInOrg(ws.id, orgId)?.name).toBe('MyWS');
    expect(repo.findManyInOrg(orgId, { page: 1, pageSize: 10 }).items.some((w) => w.id === ws.id)).toBe(true);
    repo.updateInOrg(ws.id, orgId, { name: 'Renamed' });
    expect(repo.findByIdInOrg(ws.id, orgId)?.name).toBe('Renamed');
    expect(repo.deleteInOrg(ws.id, orgId)).toBe(true);
  });
});

describe('project repo coverage', () => {
  it('creates, finds, lists, updates, and deletes a project', () => {
    const db = openDb();
    const orgId = '00000000-0000-4000-8000-000000000001';
    const wsId = '00000000-0000-4000-8000-00000000000a';
    db.prepare(
      `INSERT INTO orgs (id,name,slug,created_at,updated_at) VALUES (?, 'Org','o',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    ).run(orgId);
    db.prepare(
      `INSERT INTO workspaces (id,name,organization,org_id,created_at,updated_at) VALUES (?, 'W','O',?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    ).run(wsId, orgId);

    const repo = new ProjectRepo(db);
    const p = repo.create({ workspaceId: wsId, name: 'P', description: '' });
    expect(repo.findByIdInOrg(p.id, orgId)?.name).toBe('P');
    expect(repo.findByWorkspaceId(wsId)).toHaveLength(1);
    repo.updateInOrg(p.id, orgId, { name: 'P2' });
    expect(repo.findByIdInOrg(p.id, orgId)?.name).toBe('P2');
    expect(repo.deleteInOrg(p.id, orgId)).toBe(true);
  });
});

describe('capability repo coverage', () => {
  it('creates, finds, lists, updates, and deletes a capability', () => {
    const db = openDb();
    const wsId = '00000000-0000-4000-8000-00000000000a';
    const projectId = '00000000-0000-4000-8000-00000000000b';
    db.prepare(
      `INSERT INTO orgs (id,name,slug,created_at,updated_at) VALUES ('org1','O','o',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    ).run();
    db.prepare(
      `INSERT INTO workspaces (id,name,organization,org_id,created_at,updated_at) VALUES (?, 'W','O','org1',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    ).run(wsId);
    db.prepare(
      `INSERT INTO projects (id,workspace_id,name,description,created_at,updated_at) VALUES (?, ?, 'P','',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    ).run(projectId, wsId);

    const repo = new CapabilityRepo(db);
    const c = repo.create({ projectId, name: 'C', description: '' });
    expect(repo.findByIdInOrg(c.id, 'org1')?.name).toBe('C');
    expect(repo.findByProjectId(projectId)).toHaveLength(1);
    expect(repo.updateInOrg(c.id, 'org1', { name: 'C2' })?.name).toBe('C2');
    expect(repo.deleteInOrg(c.id, 'org1')).toBe(true);
  });
});
