import BetterSqlite3 from 'better-sqlite3';
import type Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { applyMigrations } from '@promptsheon/shared';

const SEEDED_AT = '2026-01-01T00:00:00Z';

/** Ids of the rows {@link seedTenant} creates for one organization. */
export interface SeededTenant {
  orgId: string;
  userId: string;
  workspaceId: string;
  projectId: string;
  capabilityId: string;
}

/**
 * Inserts an organization with one member user and a workspace, project and
 * capability owned by it, so tenancy tests can prove that a second
 * organization cannot see or change the first one's rows.
 */
export function seedTenant(db: Database.Database, name: string): SeededTenant {
  const tenant: SeededTenant = {
    orgId: `org-${name}`,
    userId: `user-${name}`,
    workspaceId: randomUUID(),
    projectId: `proj-${name}`,
    capabilityId: `cap-${name}`,
  };
  db.prepare('INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(tenant.orgId, name, tenant.orgId, SEEDED_AT, SEEDED_AT);
  db.prepare('INSERT INTO users (id, email, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(tenant.userId, `${tenant.userId}@example.test`, tenant.userId, SEEDED_AT, SEEDED_AT);
  db.prepare("INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, 'admin', ?)")
    .run(tenant.orgId, tenant.userId, SEEDED_AT);
  db.prepare("INSERT INTO workspaces (id, org_id, name, organization, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?)")
    .run(tenant.workspaceId, tenant.orgId, name, SEEDED_AT, SEEDED_AT);
  db.prepare("INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?)")
    .run(tenant.projectId, tenant.workspaceId, name, SEEDED_AT, SEEDED_AT);
  db.prepare("INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?)")
    .run(tenant.capabilityId, tenant.projectId, name, SEEDED_AT, SEEDED_AT);
  return tenant;
}

/**
 * Adds another workspace, with a project and capability, to an organization
 * already seeded by {@link seedTenant}, returned in the same shape.
 */
export function seedWorkspace(db: Database.Database, orgId: string, name: string): SeededTenant {
  const workspace: SeededTenant = {
    orgId,
    userId: '',
    workspaceId: randomUUID(),
    projectId: `proj-${name}`,
    capabilityId: `cap-${name}`,
  };
  db.prepare("INSERT INTO workspaces (id, org_id, name, organization, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?)")
    .run(workspace.workspaceId, orgId, name, SEEDED_AT, SEEDED_AT);
  db.prepare("INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?)")
    .run(workspace.projectId, workspace.workspaceId, name, SEEDED_AT, SEEDED_AT);
  db.prepare("INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES (?, ?, ?, '', ?, ?)")
    .run(workspace.capabilityId, workspace.projectId, name, SEEDED_AT, SEEDED_AT);
  return workspace;
}

/** Inserts an active release of the tenant's capability and returns its (UUID) id. */
export function seedRelease(db: Database.Database, tenant: SeededTenant): string {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO releases (id, capability_id, capability_version, manifest, environment, status, created_at)
     VALUES (?, ?, 1, '{}', 'dev', 'active', ?)`,
  ).run(id, tenant.capabilityId, SEEDED_AT);
  return id;
}

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'shared', 'db', 'migrations');

/** Opens an in-memory database with the migrations up to and including `version` applied. */
export function buildDbAtVersion(version: number): Database.Database {
  const db = new BetterSqlite3(':memory:');
  applyMigrations(db, migrationsThrough(version));
  return db;
}

/** Applies every remaining migration to a database built by {@link buildDbAtVersion}. */
export function migrateToLatest(db: Database.Database): void {
  applyMigrations(db, migrationsThrough(Number.MAX_SAFE_INTEGER));
}

function migrationsThrough(version: number) {
  return readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith('.up.sql'))
    .map((file) => ({ version: Number.parseInt(file.split('_')[0] ?? '', 10), name: file, up: readFileSync(join(MIGRATIONS_DIR, file), 'utf-8') }))
    .filter((migration) => migration.version > 0 && migration.version <= version)
    .sort((a, b) => a.version - b.version);
}
