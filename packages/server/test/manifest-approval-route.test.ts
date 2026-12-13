import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { registerManifestApprovalRoutes } from '../src/routes/manifest-approval.js';
import { ManifestApprovalService } from '../src/application/manifest-approval-service.js';
import { AuditChain } from '../src/audit/chain.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { MembershipRepo } from '../src/repos/org.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import type { OrgContext } from '../src/middleware/org-context.js';
import { buildTestDb } from './helpers/db.js';
import { buildLeafManifest, storeManifest } from './helpers/manifest.js';
import { testOrgContext } from './helpers/org-context.js';
import { seedTenant, type SeededTenant } from './tenancy-fixtures.js';

const SECOND_REVIEWER = 'user-a2';
/** A member who may edit but not approve: their approve vote is recorded and never counted. */
const EDITOR = 'user-a3';

describe('POST /api/manifests/:hash/approve|reject', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let tenant: SeededTenant;
  let hash: string;
  let caller: OrgContext | undefined;

  /** Authenticates later requests as `userId`, a member of the manifest's organization. */
  function actAs(userId: string): void {
    caller = testOrgContext(tenant.orgId, 'editor', userId);
  }

  beforeEach(async () => {
    db = buildTestDb();
    tenant = seedTenant(db, 'a');
    db.prepare("INSERT INTO users (id, email, name, created_at, updated_at) VALUES (?, ?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')")
      .run(SECOND_REVIEWER, `${SECOND_REVIEWER}@example.test`, SECOND_REVIEWER);
    db.prepare("INSERT INTO users (id, email, name, created_at, updated_at) VALUES (?, ?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')")
      .run(EDITOR, `${EDITOR}@example.test`, EDITOR);
    const addMember = db.prepare("INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, ?, '2026-01-01T00:00:00Z')");
    addMember.run(tenant.orgId, SECOND_REVIEWER, 'approver');
    addMember.run(tenant.orgId, EDITOR, 'editor');
    const manifestRepo = new ManifestRepo(db);
    hash = storeManifest(manifestRepo, buildLeafManifest({ metadata: { capabilityId: tenant.capabilityId } }), tenant.orgId, { goal: 'g', createdBy: 'alice' });

    app = Fastify();
    registerErrorHandler(app);
    app.addHook('preHandler', async (request) => {
      if (caller) request.orgContext = caller;
    });
    registerManifestApprovalRoutes(app, {
      service: new ManifestApprovalService(manifestRepo, new AuditChain(db), (orgId, userId) => new MembershipRepo(db).findOrgRole(orgId, userId)),
      manifests: manifestRepo,
    });
    await app.ready();
    actAs(tenant.userId);
  });

  afterEach(async () => {
    caller = undefined;
    await app.close();
    db.close();
  });

  it('records an approval', async () => {
    const response = await app.inject({ method: 'POST', url: `/api/manifests/${hash}/approve`, payload: { comment: 'lgtm' } });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { distinctApprovers: number; approvals: Array<{ userId: string; vote: string; comment: string }> };
    expect(body.distinctApprovers).toBe(1);
    expect(body.approvals[0]).toEqual({ userId: tenant.userId, vote: 'approve', comment: 'lgtm', createdAt: expect.any(String) });
  });

  it('records a rejection', async () => {
    const response = await app.inject({ method: 'POST', url: `/api/manifests/${hash}/reject`, payload: { comment: 'no' } });
    expect(response.statusCode).toBe(200);
    expect((response.json() as { distinctApprovers: number }).distinctApprovers).toBe(0);
  });

  it('rejects an empty manifest hash before invoking the service', async () => {
    const response = await app.inject({ method: 'POST', url: '/api/manifests/%20/approve', payload: {} });
    expect(response.statusCode).toBe(422);
  });

  it('counts 2 distinct approvers', async () => {
    await app.inject({ method: 'POST', url: `/api/manifests/${hash}/approve`, payload: {} });
    actAs(SECOND_REVIEWER);
    await app.inject({ method: 'POST', url: `/api/manifests/${hash}/approve`, payload: {} });
    const response = await app.inject({ method: 'GET', url: `/api/manifests/${hash}/approvals` });
    expect((response.json() as { distinctApprovers: number }).distinctApprovers).toBe(2);
  });

  it("leaves an editor's approve vote out of the count, as the release gate does", async () => {
    await app.inject({ method: 'POST', url: `/api/manifests/${hash}/approve`, payload: {} });
    actAs(EDITOR);
    const voted = await app.inject({ method: 'POST', url: `/api/manifests/${hash}/approve`, payload: {} });
    const body = voted.json() as { distinctApprovers: number; approvals: Array<{ userId: string; vote: string }> };
    expect(body.approvals.filter((approval) => approval.vote === 'approve')).toHaveLength(2);
    expect(body.distinctApprovers).toBe(1);
  });

  it('overwrites prior vote on re-vote (distinctApprovers=0 if rejected)', async () => {
    await app.inject({ method: 'POST', url: `/api/manifests/${hash}/approve`, payload: {} });
    await app.inject({ method: 'POST', url: `/api/manifests/${hash}/reject`, payload: {} });
    const response = await app.inject({ method: 'GET', url: `/api/manifests/${hash}/approvals` });
    expect((response.json() as { distinctApprovers: number }).distinctApprovers).toBe(0);
  });

  it('returns 404 for unknown manifest', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/manifests/nonexistent/approvals' });
    expect(response.statusCode).toBe(404);
  });

  it('returns 422 when the body names a userId', async () => {
    const response = await app.inject({ method: 'POST', url: `/api/manifests/${hash}/approve`, payload: { userId: SECOND_REVIEWER } });
    expect(response.statusCode).toBe(422);
  });

  it('returns 401 without an authenticated organization member', async () => {
    caller = undefined;
    const response = await app.inject({ method: 'POST', url: `/api/manifests/${hash}/approve`, payload: {} });
    expect(response.statusCode).toBe(401);
  });
});
