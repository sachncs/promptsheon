import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest, type RouteOptions } from 'fastify';
import { z } from 'zod';
import { OPERATOR_ONLY_ERROR_CODE, type OrgRole } from '@promptsheon/shared';
import { accessMatrixGate, requireClassifiedRoute } from '../../src/middleware/access-gate.js';
import { adminOnly, operatorOnlyError, platformOperatorCheck, requireAdmin } from '../../src/middleware/admin.js';
import { agentScopeAllows } from '../../src/middleware/agent-scope.js';
import { credentialRoleCeiling, effectiveOrgRole, type MemberRoleLookup } from '../../src/middleware/effective-role.js';
import type { OrgContext } from '../../src/middleware/org-context.js';
import type { Principal } from '../../src/policy/principal.js';

/**
 * Unit tests for the access-control middleware, run on a minimal Fastify app
 * whose identity the test fixes. The full-chain access-matrix suite always
 * authenticates first, so it never reaches the gate's defensive branches (a
 * signed-in route without a principal, an agent without an organization
 * role, an unmatched URL); these tests reach each one directly.
 */

/** Who the request is, as authentication and the organization context would have left it. */
interface Identity {
  principal?: Principal;
  orgContext?: OrgContext;
}

const ORG = 'org-a';
const OPERATOR_ORG = 'org-operator';

const user = (role: string, orgId = ORG): Principal => ({ type: 'User', id: 'user-1', orgId, role });
const agent: Principal = { type: 'Agent', id: 'agent-1', orgId: ORG, classification: 'internal' };
const system: Principal = { type: 'System', id: 'development' };
const member = (role: OrgRole, orgId = ORG): OrgContext => ({ userId: 'user-1', orgId, role });

const apps: FastifyInstance[] = [];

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
  });
  register(app);
  await app.ready();
  return app;
}

/** Route patterns taken from ACCESS_MATRIX, one per kind of access, plus one the matrix does not list. */
const ROUTES = {
  public: '/api/health',
  credential: '/api/audit/ingest',
  onboarding: '/api/bootstrap/admin',
  signedIn: '/api/evidence/signing-key',
  operator: '/api/feature-flags',
  readers: '/api/alert-rules',
  admins: '/api/workspaces/:workspaceId/agent-specifications/:hash/memories',
  unlisted: '/api/not-in-the-access-matrix',
} as const;

/** An app gated by the access matrix, whose platform-operator check answers `operator`. */
function gatedApp(identity: Identity, operator = false): Promise<FastifyInstance> {
  return appWith(identity, (app) => {
    app.addHook('preHandler', accessMatrixGate({ platformOperator: () => operator }));
    const ok = async () => ({ ok: true });
    app.get(ROUTES.public, ok);
    app.post(ROUTES.credential, ok);
    app.get(ROUTES.onboarding, ok);
    app.get(ROUTES.signedIn, ok);
    app.get(ROUTES.operator, ok);
    app.get(ROUTES.readers, ok);
    app.post(ROUTES.readers, ok);
    app.get(ROUTES.admins, ok);
    app.get(ROUTES.unlisted, ok);
  });
}

describe('accessMatrixGate', () => {
  it('admits anyone to public, credential and onboarding routes, which check their own secret or state', async () => {
    const app = await gatedApp({});
    expect((await app.inject({ method: 'GET', url: ROUTES.public })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: ROUTES.credential })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: ROUTES.onboarding })).statusCode).toBe(200);
  });

  it('refuses a signed-in route to a caller with no principal, with 401 UNAUTHORIZED', async () => {
    const app = await gatedApp({});
    const response = await app.inject({ method: 'GET', url: ROUTES.signedIn });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: { code: 'UNAUTHORIZED', message: 'Sign in to call this route' } });
  });

  it('admits any principal to a signed-in route, operator or not', async () => {
    // Not a platform operator: a signed-in route must not fall through to the operator rule.
    const app = await gatedApp({ principal: user('viewer'), orgContext: member('viewer') }, false);
    expect((await app.inject({ method: 'GET', url: ROUTES.signedIn })).statusCode).toBe(200);
  });

  it('refuses an operator route to anyone the operator check rejects, naming the route in the message', async () => {
    const app = await gatedApp({ principal: user('admin'), orgContext: member('admin') }, false);
    const response = await app.inject({ method: 'GET', url: ROUTES.operator });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: operatorOnlyError('This route').error });
    expect(response.body).toContain('"message":"This route applies to every organization;');
  });

  it('admits a platform operator to an operator route', async () => {
    const app = await gatedApp({ principal: user('admin'), orgContext: member('admin') }, true);
    expect((await app.inject({ method: 'GET', url: ROUTES.operator })).statusCode).toBe(200);
  });

  it('admits a member whose role the route lists and refuses one it does not, listing the roles', async () => {
    const viewer = await gatedApp({ principal: user('viewer'), orgContext: member('viewer') });
    expect((await viewer.inject({ method: 'GET', url: ROUTES.readers })).statusCode).toBe(200);
    const refused = await viewer.inject({ method: 'POST', url: ROUTES.readers });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toEqual({ error: { code: 'INSUFFICIENT_ROLE', message: 'Requires one of: editor, approver, admin' } });

    const editor = await gatedApp({ principal: user('admin'), orgContext: member('editor') });
    const adminsOnly = await editor.inject({ method: 'GET', url: '/api/workspaces/w1/agent-specifications/h1/memories' });
    expect(adminsOnly.statusCode).toBe(403);
    expect(adminsOnly.json()).toEqual({ error: { code: 'INSUFFICIENT_ROLE', message: 'Requires one of: admin' } });
  });

  it('decides a member route by the organization context, not the role the principal carries', async () => {
    // The principal still carries the key's admin role; the resolved membership is viewer.
    const app = await gatedApp({ principal: user('admin'), orgContext: member('viewer') });
    expect((await app.inject({ method: 'POST', url: ROUTES.readers })).statusCode).toBe(403);
  });

  it('lets an agent credential through a member route, since authentication already limited it by scope', async () => {
    const app = await gatedApp({ principal: agent });
    expect((await app.inject({ method: 'POST', url: ROUTES.readers })).statusCode).toBe(200);
  });

  it('refuses a member route without an organization context to anyone but an agent', async () => {
    const missing = { error: { code: 'MISSING_ORG_CONTEXT', message: 'authenticated organization context required' } };
    const identities: Identity[] = [{}, { principal: user('admin') }, { principal: system }];
    for (const identity of identities) {
      const app = await gatedApp(identity);
      const response = await app.inject({ method: 'GET', url: ROUTES.readers });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual(missing);
    }
  });

  it('refuses a matched route the matrix does not list, even to a platform operator', async () => {
    const app = await gatedApp({ principal: user('admin'), orgContext: member('admin') }, true);
    const response = await app.inject({ method: 'GET', url: ROUTES.unlisted });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: { code: 'UNCLASSIFIED_ROUTE', message: 'This route has no access rule' } });
  });

  it('leaves a URL that matched no route to the not-found handler', async () => {
    const app = await gatedApp({});
    expect((await app.inject({ method: 'GET', url: '/api/no-such-route' })).statusCode).toBe(404);
  });

  it('gates HEAD exactly as the GET it mirrors', async () => {
    const viewer = await gatedApp({ principal: user('viewer'), orgContext: member('viewer') });
    expect((await viewer.inject({ method: 'HEAD', url: ROUTES.readers })).statusCode).toBe(200);
    expect((await viewer.inject({ method: 'HEAD', url: ROUTES.signedIn })).statusCode).toBe(200);
    expect((await viewer.inject({ method: 'HEAD', url: ROUTES.operator })).statusCode).toBe(403);
  });
});

describe('requireClassifiedRoute', () => {
  const route = (method: RouteOptions['method'], url: string): RouteOptions => ({ method, url, handler: async () => ({}) });

  it('accepts a route the matrix lists, including HEAD for a listed GET', () => {
    expect(() => requireClassifiedRoute(route('GET', ROUTES.readers))).not.toThrow();
    expect(() => requireClassifiedRoute(route('HEAD', ROUTES.readers))).not.toThrow();
    expect(() => requireClassifiedRoute(route(['GET', 'POST'], ROUTES.readers))).not.toThrow();
  });

  it('rejects an unlisted route, naming its key and where to add it', () => {
    expect(() => requireClassifiedRoute(route('GET', ROUTES.unlisted))).toThrow(
      `Route GET ${ROUTES.unlisted} has no entry in ACCESS_MATRIX (src/policy/access-matrix.ts); add one before registering it`,
    );
  });

  it('checks every method of a multi-method route, rejecting the unlisted one', () => {
    // GET /api/health is listed; POST /api/health is not.
    expect(() => requireClassifiedRoute(route(['GET', 'POST'], ROUTES.public))).toThrow(/^Route POST \/api\/health has no entry/);
  });

  it('stops registration when installed as an onRoute hook', () => {
    const app = Fastify();
    apps.push(app);
    app.addHook('onRoute', requireClassifiedRoute);
    expect(() => app.get(ROUTES.unlisted, async () => ({}))).toThrow(/has no entry in ACCESS_MATRIX/);
  });
});

describe('requireAdmin', () => {
  const adminApp = (identity: Identity) => appWith(identity, (app) => {
    app.get('/admin', { preHandler: requireAdmin() }, async () => ({ ok: true }));
  });

  it('refuses a request without an organization context with 401 NO_ORG_CONTEXT', async () => {
    const response = await (await adminApp({ principal: user('admin') })).inject({ method: 'GET', url: '/admin' });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: { code: 'NO_ORG_CONTEXT', message: 'admin route requires org context' } });
  });

  it('refuses a member below admin with 403 INSUFFICIENT_ROLE', async () => {
    const response = await (await adminApp({ orgContext: member('approver') })).inject({ method: 'GET', url: '/admin' });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: { code: 'INSUFFICIENT_ROLE', message: 'Requires admin role' } });
  });

  it('admits an admin', async () => {
    const response = await (await adminApp({ orgContext: member('admin') })).inject({ method: 'GET', url: '/admin' });
    expect(response.statusCode).toBe(200);
  });
});

/** What `check` answers for a request carrying `identity`. */
async function decide(identity: Identity, check: (request: FastifyRequest) => boolean): Promise<boolean> {
  const app = await appWith(identity, (registered) => {
    registered.get('/check', async (request) => ({ allowed: check(request) }));
  });
  const response = await app.inject({ method: 'GET', url: '/check' });
  expect(response.statusCode).toBe(200);
  return z.object({ allowed: z.boolean() }).parse(response.json()).allowed;
}

describe('adminOnly', () => {
  it('is true only for an organization admin, and false without an organization context', async () => {
    expect(await decide({ orgContext: member('admin') }, adminOnly)).toBe(true);
    expect(await decide({ orgContext: member('approver') }, adminOnly)).toBe(false);
    expect(await decide({ principal: user('admin') }, adminOnly)).toBe(false);
  });
});

describe('platformOperatorCheck', () => {
  /** A membership lookup that answers `role` in the operator organization and nothing elsewhere. */
  const operatorMembership = (role: OrgRole | null): MemberRoleLookup => (orgId) => (orgId === OPERATOR_ORG ? role : null);
  /** A caller who is an admin of every organization, so only the key or context can refuse them. */
  const everyOrgAdmin: MemberRoleLookup = () => 'admin';
  const check = (operatorOrg: string | undefined, lookup: MemberRoleLookup) => platformOperatorCheck(() => operatorOrg, lookup);

  it('treats the development system principal as an operator even before any organization operates the platform', async () => {
    expect(await decide({ principal: system }, check(undefined, everyOrgAdmin))).toBe(true);
  });

  it('names no operator while no organization operates the platform', async () => {
    expect(await decide({ principal: user('admin', OPERATOR_ORG) }, check(undefined, everyOrgAdmin))).toBe(false);
  });

  it('inside an organization context, admits only an admin of the operator organization', async () => {
    const operatorCheck = check(OPERATOR_ORG, everyOrgAdmin);
    expect(await decide({ principal: user('admin', OPERATOR_ORG), orgContext: member('admin', OPERATOR_ORG) }, operatorCheck)).toBe(true);
    expect(await decide({ principal: user('admin', OPERATOR_ORG), orgContext: member('approver', OPERATOR_ORG) }, operatorCheck)).toBe(false);
    expect(await decide({ principal: user('admin'), orgContext: member('admin') }, operatorCheck)).toBe(false);
  });

  it('outside an organization context, refuses a key scoped to another organization even when its holder is an operator admin', async () => {
    expect(await decide({ principal: user('admin', ORG) }, check(OPERATOR_ORG, everyOrgAdmin))).toBe(false);
  });

  it('outside an organization context, applies the effective role of the caller\'s current membership', async () => {
    const admin = user('admin', OPERATOR_ORG);
    expect(await decide({ principal: admin }, check(OPERATOR_ORG, operatorMembership('admin')))).toBe(true);
    expect(await decide({ principal: admin }, check(OPERATOR_ORG, operatorMembership('editor')))).toBe(false);
    expect(await decide({ principal: admin }, check(OPERATOR_ORG, operatorMembership(null)))).toBe(false);
    expect(await decide({ principal: user('reader', OPERATOR_ORG) }, check(OPERATOR_ORG, operatorMembership('admin')))).toBe(false);
  });

  it('never makes an agent credential or an anonymous caller an operator', async () => {
    const operatorAgent: Principal = { type: 'Agent', id: 'agent-1', orgId: OPERATOR_ORG, classification: 'internal' };
    expect(await decide({ principal: operatorAgent }, check(OPERATOR_ORG, everyOrgAdmin))).toBe(false);
    expect(await decide({}, check(OPERATOR_ORG, everyOrgAdmin))).toBe(false);
  });
});

describe('operatorOnlyError', () => {
  it('names what was refused and who may change it, under the shared error code', () => {
    const { error } = operatorOnlyError('The vault key');
    expect(error.code).toBe(OPERATOR_ONLY_ERROR_CODE);
    expect(error.message).toBe(
      'The vault key applies to every organization; only a platform operator (an admin of PROMPTSHEON_OPERATOR_ORG_ID, or of the organization that onboarded the install when it is unset) may change it',
    );
  });
});

describe('agentScopeAllows', () => {
  it('grants a route below a granted prefix, matching from the start of the pattern', () => {
    expect(agentScopeAllows(['gateway'], 'GET', '/v1/models/:model')).toBe(true);
    expect(agentScopeAllows(['gateway'], 'GET', '/api/proxy/v1/models')).toBe(false);
  });
});

describe('credentialRoleCeiling and effectiveOrgRole', () => {
  it('lets every organization role name itself', () => {
    const roles: OrgRole[] = ['viewer', 'editor', 'approver', 'admin'];
    for (const role of roles) {
      expect(credentialRoleCeiling(role)).toBe(role);
      expect(effectiveOrgRole(role, role)).toBe(role);
    }
  });

  it('takes the lower of a viewer and an admin, whichever side each is on', () => {
    expect(effectiveOrgRole('viewer', 'admin')).toBe('viewer');
    expect(effectiveOrgRole('admin', 'viewer')).toBe('viewer');
  });
});
