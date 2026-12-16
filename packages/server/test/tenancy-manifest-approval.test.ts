import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { registerManifestApprovalRoutes } from '../src/routes/manifest-approval.js';
import { registerApprovalRoutes } from '../src/routes/approval.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { ManifestApprovalService } from '../src/application/manifest-approval-service.js';
import { AuditChain } from '../src/audit/chain.js';
import { UserRepo } from '../src/repos/user.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { MembershipRepo } from '../src/repos/org.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import type { OrgContext } from '../src/middleware/org-context.js';
import { buildTestDb } from './helpers/db.js';
import { buildLeafManifest, storeManifest } from './helpers/manifest.js';
import { testOrgContext } from './helpers/org-context.js';
import { seedTenant } from './tenancy-fixtures.js';

describe('manifest maker-checker votes across organizations', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let hash: string;
  let caller: OrgContext | undefined;

  beforeEach(async () => {
    db = buildTestDb();
    seedTenant(db, 'a');
    seedTenant(db, 'b');
    const manifestRepo = new ManifestRepo(db);
    hash = storeManifest(manifestRepo, buildLeafManifest({ metadata: { capabilityId: 'cap-a' } }), 'org-a', { createdBy: 'user-a' });
    app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('preHandler', async (request) => {
      if (caller) {
        request.userId = caller.userId;
        request.orgContext = caller;
      }
    });
    registerManifestApprovalRoutes(app, {
      service: new ManifestApprovalService(manifestRepo, new AuditChain(db), (orgId, userId) => new MembershipRepo(db).findOrgRole(orgId, userId)),
      manifests: manifestRepo,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('records the vote as the authenticated user of the owning organization', async () => {
    caller = testOrgContext('org-a', 'editor', 'user-a');
    const response = await app.inject({ method: 'POST', url: `/api/manifests/${hash}/approve`, payload: { comment: 'lgtm' } });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { approvals: Array<{ userId: string }> };
    expect(body.approvals.map((a) => a.userId)).toEqual(['user-a']);
  });

  it('refuses a voter identity supplied in the request body', async () => {
    caller = testOrgContext('org-a', 'editor', 'user-a');
    const response = await app.inject({ method: 'POST', url: `/api/manifests/${hash}/approve`, payload: { userId: 'user-b' } });
    expect(response.statusCode).toBe(422);
    const approvals = (await app.inject({ method: 'GET', url: `/api/manifests/${hash}/approvals` })).json() as { approvals: unknown[] };
    expect(approvals.approvals).toEqual([]);
  });

  it('does not let another organization vote on or read the manifest', async () => {
    caller = testOrgContext('org-b', 'admin', 'user-b');
    expect((await app.inject({ method: 'POST', url: `/api/manifests/${hash}/approve`, payload: {} })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/manifests/${hash}/reject`, payload: {} })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/manifests/${hash}/approvals` })).statusCode).toBe(404);
    const count = db.prepare('SELECT COUNT(*) AS n FROM manifest_approvals').get() as { n: number };
    expect(count.n).toBe(0);
  });

  it('refuses a vote without an authenticated user', async () => {
    caller = undefined;
    expect((await app.inject({ method: 'POST', url: `/api/manifests/${hash}/approve`, payload: {} })).statusCode).toBe(401);
  });
});

describe('release-keyed votes', () => {
  it('refuses a vote from an agent credential that has no member identity', async () => {
    const db = buildTestDb();
    const app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('preHandler', async (request) => {
      request.userId = 'agent-1';
      request.agentOrgId = 'org-a';
    });
    registerApprovalRoutes(app, { releaseRepo: new ReleaseRepo(db), manifestRepo: new ManifestRepo(db), voterRole: () => null, audit: new AuditChain(db), users: new UserRepo(db) });
    const response = await app.inject({ method: 'POST', url: '/api/releases/rel-1/approvals', payload: { decision: 'approve' } });
    expect(response.statusCode).toBe(401);
    await app.close();
    db.close();
  });
});
