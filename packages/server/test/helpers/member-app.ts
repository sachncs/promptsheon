import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import type { OrgRole } from '@promptsheon/shared';
import { accessMatrixGate } from '../../src/middleware/access-gate.js';
import { registerErrorHandler } from '../../src/routes/error-handler.js';
import { buildTestDb } from './db.js';
import { testOrgContext } from './org-context.js';

/** Header naming the organization a test request acts in. */
export const ORG_HEADER = 'x-test-org';
/** Header naming the caller's organization role. */
export const ROLE_HEADER = 'x-test-role';

const ROLES: readonly OrgRole[] = ['admin', 'approver', 'editor', 'viewer'];

function isOrgRole(value: unknown): value is OrgRole {
  return ROLES.some((role) => role === value);
}

/**
 * Headers that make a request from a member of `orgId` holding `role`, as
 * {@link memberApp} reads them.
 */
export function asMember(orgId: string, role: OrgRole): Record<string, string> {
  return { [ORG_HEADER]: orgId, [ROLE_HEADER]: role };
}

/**
 * A Fastify app behind the production access gate: each request carries the
 * organization context its {@link asMember} headers name, the gate enforces
 * `ACCESS_MATRIX` on it exactly as the server does, and errors take the
 * repository's `{ error: { code, message } }` envelope. A request without the
 * headers has no organization context. `register` installs the routes under
 * test. Caller closes the app.
 */
export async function memberApp(register: (app: FastifyInstance) => void): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('onRequest', async (request) => {
    const orgId = request.headers[ORG_HEADER];
    const role = request.headers[ROLE_HEADER];
    if (typeof orgId === 'string' && isOrgRole(role)) {
      request.orgContext = testOrgContext(orgId, role);
    }
  });
  app.addHook('preHandler', accessMatrixGate({ platformOperator: () => false }));
  registerErrorHandler(app);
  register(app);
  await app.ready();
  return app;
}

/** The organization tree a capability lives in, as the tenant-scoped repos join it. */
export interface SeededOrg {
  orgId: string;
  workspaceId: string;
  projectId: string;
  capabilityId: string;
}

/**
 * Opens a migrated in-memory database with foreign keys enforced, as the
 * server's connection does, so cascades and references behave as in
 * production. Caller closes it.
 */
export function buildEnforcedTestDb(): Database.Database {
  const db = buildTestDb();
  db.pragma('foreign_keys = ON');
  return db;
}

/**
 * Inserts an organization with one workspace, project and capability, using
 * `n` to keep ids and slugs distinct. Ids are UUIDs so routes that validate
 * them accept them.
 */
export function seedOrg(db: Database.Database, n: number): SeededOrg {
  const id = (kind: number) => `00000000-0000-4000-8${String(kind).padStart(3, '0')}-${String(n).padStart(12, '0')}`;
  const seeded = { orgId: id(1), workspaceId: id(2), projectId: id(3), capabilityId: id(4) };
  const now = '2026-01-01T00:00:00.000Z';
  db.prepare('INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(seeded.orgId, `Org ${n}`, `org-${n}`, now, now);
  db.prepare('INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(seeded.workspaceId, `Workspace ${n}`, '', seeded.orgId, now, now);
  db.prepare('INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(seeded.projectId, seeded.workspaceId, `Project ${n}`, '', now, now);
  db.prepare('INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(seeded.capabilityId, seeded.projectId, `Capability ${n}`, '', now, now);
  return seeded;
}
