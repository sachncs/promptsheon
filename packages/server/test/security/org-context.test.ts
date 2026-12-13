import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type Database from 'better-sqlite3';
import type { OrgRole } from '@promptsheon/shared';
import {
  actingMemberId,
  assertOrgScope,
  getOrgContext,
  orgContextMiddleware,
  requireOrganizationId,
  requireOrgMember,
  requireRole,
  type OrgContext,
} from '../../src/middleware/org-context.js';
import type { Principal } from '../../src/policy/principal.js';
import { MembershipRepo } from '../../src/repos/org.js';
import { buildDbAtVersion, migrateToLatest, seedTenant, type SeededTenant } from '../tenancy-fixtures.js';

/**
 * Unit tests for the organization-context middleware and the helpers routes
 * use to read it, on a minimal Fastify app whose identity the test fixes.
 * The full-chain suites always authenticate a member first, so they never
 * reach the refusals for a missing, agent or system principal, nor the
 * helpers' answers without an organization context.
 */

/** Who the request is, as authentication (and, for the helpers, the organization context) left it. */
interface Identity {
  principal?: Principal;
  orgContext?: OrgContext;
  agentOrgId?: string;
  userId?: string;
}

let db: Database.Database;
let memberships: MembershipRepo;
let tenant: SeededTenant;
const apps: FastifyInstance[] = [];

beforeAll(() => {
  db = buildDbAtVersion(0);
  migrateToLatest(db);
  tenant = seedTenant(db, 'a');
  memberships = new MembershipRepo(db);
});

afterAll(() => {
  db.close();
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

/** A Fastify app that stamps `identity` on every request, with routes and hooks installed by `register`. */
async function appWith(identity: Identity, register: (app: FastifyInstance) => void): Promise<FastifyInstance> {
  const app = Fastify();
  apps.push(app);
  app.addHook('onRequest', async (request) => {
    if (identity.principal) request.principal = identity.principal;
    if (identity.orgContext) request.orgContext = identity.orgContext;
    if (identity.agentOrgId) request.agentOrgId = identity.agentOrgId;
    if (identity.userId) request.userId = identity.userId;
  });
  register(app);
  await app.ready();
  return app;
}

/** GETs a route behind {@link orgContextMiddleware} that answers the context it resolved, or `{}`. */
async function resolve(identity: Identity, systemOrganizationId?: () => string | undefined) {
  const app = await appWith(identity, (registered) => {
    registered.addHook('preHandler', orgContextMiddleware(
      systemOrganizationId ? { membershipRepo: memberships, systemOrganizationId } : { membershipRepo: memberships },
    ));
    registered.get('/whoami', async (request) => request.orgContext ?? {});
  });
  return app.inject({ method: 'GET', url: '/whoami' });
}

const userKey = (role: string, id = tenant.userId): Principal => ({ type: 'User', id, orgId: tenant.orgId, role });
const systemPrincipal: Principal = { type: 'System', id: 'development' };
const MISSING_ORG_CONTEXT = { error: { code: 'MISSING_ORG_CONTEXT', message: 'authenticated organization context required' } };

describe('orgContextMiddleware', () => {
  it('resolves a member to their organization with the lesser of key and membership role', async () => {
    const response = await resolve({ principal: userKey('editor') });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ userId: tenant.userId, orgId: tenant.orgId, role: 'editor' });
  });

  it('refuses a caller that is not a member of the key\'s organization with 403 NOT_ORG_MEMBER', async () => {
    const response = await resolve({ principal: userKey('admin', 'user-stranger') });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: { code: 'NOT_ORG_MEMBER', message: 'User is not a member of the org' } });
  });

  it('refuses an unauthenticated request with 401 MISSING_ORG_CONTEXT', async () => {
    const response = await resolve({});
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(MISSING_ORG_CONTEXT);
  });

  it('refuses an agent credential, which holds no membership, even when its id is a member\'s', async () => {
    // Reusing a member's id proves the refusal comes from the principal type, not a failed membership lookup.
    const response = await resolve({ principal: { type: 'Agent', id: tenant.userId, orgId: tenant.orgId, classification: 'internal' } });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(MISSING_ORG_CONTEXT);
  });

  it('refuses the system principal when no development organization is configured', async () => {
    const response = await resolve({ principal: systemPrincipal });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual(MISSING_ORG_CONTEXT);
  });

  it('makes the system principal an admin of the development organization', async () => {
    const response = await resolve({ principal: systemPrincipal }, () => tenant.orgId);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ userId: 'development', orgId: tenant.orgId, role: 'admin' });
  });

  it('answers 503 SYSTEM_ORG_UNAVAILABLE for the system principal before any organization exists', async () => {
    const response = await resolve({ principal: systemPrincipal }, () => undefined);
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: { code: 'SYSTEM_ORG_UNAVAILABLE', message: 'No local organization is available for the development principal' },
    });
  });

  it('never gives a user the system principal\'s admin context where a development organization is configured', async () => {
    const response = await resolve({ principal: userKey('viewer') }, () => 'org-development');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ userId: tenant.userId, orgId: tenant.orgId, role: 'viewer' });
  });
});

describe('requireRole', () => {
  const roleApp = (identity: Identity, roles: OrgRole[]) => appWith(identity, (app) => {
    app.get('/gated', { preHandler: requireRole(roles) }, async () => ({ ok: true }));
  });
  const context = (role: OrgRole): OrgContext => ({ userId: 'u1', orgId: 'o1', role });

  it('refuses a request without an organization context with 401 NO_ORG_CONTEXT', async () => {
    const response = await (await roleApp({}, ['viewer'])).inject({ method: 'GET', url: '/gated' });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: { code: 'NO_ORG_CONTEXT', message: 'orgContextMiddleware must run first' } });
  });

  it('refuses a role outside the list with 403 INSUFFICIENT_ROLE, naming the roles it admits', async () => {
    const response = await (await roleApp({ orgContext: context('viewer') }, ['editor', 'admin'])).inject({ method: 'GET', url: '/gated' });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: { code: 'INSUFFICIENT_ROLE', message: 'Requires one of: editor, admin' } });
  });

  it('admits a listed role', async () => {
    const response = await (await roleApp({ orgContext: context('editor') }, ['editor', 'admin'])).inject({ method: 'GET', url: '/gated' });
    expect(response.statusCode).toBe(200);
  });
});

/** Runs `handle` as the only route of an app whose requests carry `identity`. */
async function call(identity: Identity, handle: (request: FastifyRequest, reply: FastifyReply) => unknown) {
  const app = await appWith(identity, (registered) => {
    registered.get('/route', async (request, reply) => handle(request, reply));
  });
  return app.inject({ method: 'GET', url: '/route' });
}

const memberContext: OrgContext = { userId: 'member-1', orgId: 'org-1', role: 'viewer' };

describe('getOrgContext', () => {
  it('returns the established context', async () => {
    expect((await call({ orgContext: memberContext }, (request) => getOrgContext(request))).json()).toEqual(memberContext);
  });

  it('throws, naming what is missing, when no organization context was established', async () => {
    const thrown: unknown[] = [];
    await call({}, (request) => {
      try {
        return getOrgContext(request);
      } catch (error) {
        thrown.push(error);
        return {};
      }
    });
    expect(thrown).toHaveLength(1);
    expect(thrown[0]).toBeInstanceOf(Error);
    expect(thrown[0]).toHaveProperty('message', 'orgContext not set on request');
  });
});

describe('assertOrgScope', () => {
  /** What `assertOrgScope` returned for `requestedOrgId`, and the response it left. */
  async function scope(identity: Identity, requestedOrgId: string) {
    const results: boolean[] = [];
    const response = await call(identity, (request, reply) => {
      const allowed = assertOrgScope(request, requestedOrgId, reply);
      results.push(allowed);
      return allowed ? { ok: true } : reply;
    });
    return { results, response };
  }

  it('answers 404, as if the organization did not exist, for another organization', async () => {
    const { results, response } = await scope({ orgContext: memberContext }, 'org-2');
    expect(results).toEqual([false]);
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'organization not found' } });
  });

  it('answers 404 without any organization context', async () => {
    const { results, response } = await scope({}, 'org-1');
    expect(results).toEqual([false]);
    expect(response.statusCode).toBe(404);
  });

  it('admits the caller\'s own organization, a member\'s or an agent\'s', async () => {
    expect((await scope({ orgContext: memberContext }, 'org-1')).results).toEqual([true]);
    expect((await scope({ agentOrgId: 'org-agent' }, 'org-agent')).results).toEqual([true]);
  });
});

describe('actingMemberId', () => {
  const acting = async (identity: Identity) => (await call(identity, (request) => ({ id: actingMemberId(request) }))).json();

  it('prefers the resolved member, then the authenticated user, then `system`', async () => {
    expect(await acting({ orgContext: memberContext, userId: 'user-x' })).toEqual({ id: 'member-1' });
    expect(await acting({ userId: 'user-x' })).toEqual({ id: 'user-x' });
    expect(await acting({})).toEqual({ id: 'system' });
  });
});

describe('requireOrganizationId', () => {
  const organization = (identity: Identity) => call(identity, (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    return organizationId === null ? reply : { organizationId };
  });

  it('returns a member\'s organization, or an agent credential\'s', async () => {
    expect((await organization({ orgContext: memberContext })).json()).toEqual({ organizationId: 'org-1' });
    expect((await organization({ agentOrgId: 'org-agent' })).json()).toEqual({ organizationId: 'org-agent' });
  });

  it('answers 401 NO_ORG_CONTEXT when the request has no organization', async () => {
    const response = await organization({});
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
  });
});

describe('requireOrgMember', () => {
  const memberOf = (identity: Identity) => call(identity, (request, reply) => {
    const context = requireOrgMember(request, reply);
    return context === null ? reply : context;
  });

  it('returns the resolved member', async () => {
    expect((await memberOf({ orgContext: memberContext })).json()).toEqual(memberContext);
  });

  it('answers 401 NO_ORG_CONTEXT to an agent credential, which is no person', async () => {
    const response = await memberOf({ agentOrgId: 'org-agent' });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: { code: 'NO_ORG_CONTEXT', message: 'an authenticated organization member is required' } });
  });
});
