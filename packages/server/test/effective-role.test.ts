import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import type { AppConfig } from '@promptsheon/shared';
import { authMiddleware } from '../src/middleware/auth.js';
import { orgContextMiddleware, requireRole } from '../src/middleware/org-context.js';
import { adminOnly, requireAdmin } from '../src/middleware/admin.js';
import { credentialRoleCeiling, effectiveOrgRole } from '../src/middleware/effective-role.js';
import { registerOrgTeamRoutes } from '../src/routes/org-team.js';
import { AuditChain } from '../src/audit/chain.js';
import { registerIdentityRoutes } from '../src/routes/identity.js';
import { IdentityService } from '../src/application/identity-service.js';
import { AgentIdentityRepo } from '../src/repos/agent-identity.js';
import { ApiKeyRepo } from '../src/repos/api-key.js';
import { MembershipRepo, OrgRepo, TeamRepo } from '../src/repos/org.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { CedarAuthorizer, installDefaultAuthorizer } from '../src/policy/gate.js';
import { buildDbAtVersion, migrateToLatest, seedTenant, type SeededTenant } from './tenancy-fixtures.js';

const config: AppConfig = {
  server: {
    port: 8080, host: '127.0.0.1', dbPath: 'test.db', casPath: '.test-cas', frontendPath: './frontend/dist',
    corsOrigin: '', logLevel: 'info', nodeEnv: 'test', fipsMode: false,
  },
  llm: { defaultProvider: 'openai', defaultModel: 'gpt-4', apiKeyEnvVar: 'OPENAI_API_KEY', maxRetries: 5, timeoutMs: 120000 },
  auth: { enabled: true, jwtSecret: 'test-secret' },
  selfEvolve: { enabled: false, defaultCooldownSec: 900, maxConcurrent: 3 },
};

describe('effectiveOrgRole', () => {
  it('is the less privileged of the credential role and the membership role', () => {
    expect(effectiveOrgRole('admin', 'editor')).toBe('editor');
    expect(effectiveOrgRole('admin', 'approver')).toBe('approver');
    expect(effectiveOrgRole('editor', 'admin')).toBe('editor');
    expect(effectiveOrgRole('editor', 'approver')).toBe('editor');
    expect(effectiveOrgRole('reader', 'admin')).toBe('viewer');
    expect(effectiveOrgRole('admin', 'admin')).toBe('admin');
  });

  it('maps key roles onto organization roles, failing closed for roles that name none', () => {
    expect(credentialRoleCeiling('reader')).toBe('viewer');
    expect(credentialRoleCeiling('system')).toBe('viewer');
    expect(credentialRoleCeiling('constructor')).toBe('viewer');
    expect(credentialRoleCeiling('approver')).toBe('approver');
  });
});

describe('authorization uses the effective role, not the role a key was minted with', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let tenant: SeededTenant;
  let memberships: MembershipRepo;
  let apiKeys: ApiKeyRepo;

  /** Issues a key of `role` for `userId` in the tenant's organization and returns its bearer header. */
  const keyFor = (userId: string, role: string): { authorization: string } => {
    const token = `pk_${role}_${userId}`;
    apiKeys.create({ userId, organizationId: tenant.orgId, name: role, keyHash: createHash('sha256').update(token).digest('hex'), keyPrefix: token.slice(0, 12), role });
    return { authorization: `Bearer ${token}` };
  };

  beforeEach(async () => {
    const authorizer = new CedarAuthorizer({});
    authorizer.load();
    installDefaultAuthorizer(authorizer);
    db = buildDbAtVersion(0);
    migrateToLatest(db);
    tenant = seedTenant(db, 'a');
    memberships = new MembershipRepo(db);
    apiKeys = new ApiKeyRepo(db);

    app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('preHandler', authMiddleware(config, apiKeys));
    app.addHook('preHandler', orgContextMiddleware({ membershipRepo: memberships }));
    await registerOrgTeamRoutes(app, { orgRepo: new OrgRepo(db), teamRepo: new TeamRepo(db), membershipRepo: memberships, auditChain: new AuditChain(db) });
    registerIdentityRoutes(app, { service: new IdentityService(new AgentIdentityRepo(db)) });
    app.post('/api/admin-probe', { preHandler: requireAdmin() }, async () => ({ ok: true }));
    app.post('/api/decide-probe', { preHandler: requireRole(['admin', 'approver']) }, async () => ({ ok: true }));
    app.get('/api/whoami', async (request) => ({ admin: adminOnly(request), principalRole: request.principal?.type === 'User' ? request.principal.role : null }));
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('refuses every admin action to a member demoted to editor who still holds an admin key', async () => {
    const adminKey = keyFor(tenant.userId, 'admin');
    memberships.addOrgMember(tenant.orgId, tenant.userId, 'editor');

    const responses = await Promise.all([
      app.inject({ method: 'POST', url: `/api/orgs/${tenant.orgId}/members`, headers: adminKey, payload: { userId: tenant.userId, role: 'admin' } }),
      app.inject({ method: 'PUT', url: `/api/orgs/${tenant.orgId}`, headers: adminKey, payload: { name: 'Renamed' } }),
      app.inject({ method: 'POST', url: '/api/orgs', headers: adminKey, payload: { name: 'New', slug: 'new-org' } }),
      app.inject({ method: 'POST', url: '/api/identity/keys', headers: adminKey, payload: { agentId: 'agent-1', organizationId: tenant.orgId } }),
      app.inject({ method: 'POST', url: '/api/admin-probe', headers: adminKey }),
      app.inject({ method: 'POST', url: '/api/decide-probe', headers: adminKey }),
    ]);

    expect(responses.map((response) => response.statusCode)).toEqual([403, 403, 403, 403, 403, 403]);
    expect(memberships.findOrgRole(tenant.orgId, tenant.userId)).toBe('editor');
    const whoami = await app.inject({ method: 'GET', url: '/api/whoami', headers: adminKey });
    expect(whoami.json()).toEqual({ admin: false, principalRole: 'editor' });
  });

  it('keeps a reader key read-only even when its holder is an admin', async () => {
    const readerKey = keyFor(tenant.userId, 'reader');
    const write = await app.inject({ method: 'POST', url: '/api/admin-probe', headers: readerKey });
    const read = await app.inject({ method: 'GET', url: '/api/whoami', headers: readerKey });
    expect(write.statusCode).toBe(403);
    expect(read.json()).toEqual({ admin: false, principalRole: 'viewer' });
  });

  it('still admits an admin holding an admin key', async () => {
    const adminKey = keyFor(tenant.userId, 'admin');
    const created = await app.inject({ method: 'POST', url: '/api/orgs', headers: adminKey, payload: { name: 'New', slug: 'new-org' } });
    const probe = await app.inject({ method: 'POST', url: '/api/admin-probe', headers: adminKey });
    expect([created.statusCode, probe.statusCode]).toEqual([201, 200]);
  });
});
