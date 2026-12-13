import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { resolve } from 'node:path';
import { registerOrgTeamRoutes } from '../../src/routes/org-team.js';
import { AuditChain } from '../../src/audit/chain.js';
import { OrgRepo, TeamRepo, MembershipRepo } from '../../src/repos/org.js';
import { CedarAuthorizer, cedarGate, installDefaultAuthorizer } from '../../src/policy/gate.js';
import { applyMigrations } from '@promptsheon/shared';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerErrorHandler } from '../../src/routes/error-handler.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, '..', '..', '..', 'shared', 'db', 'migrations');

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

describe('Cedar preHandler on /api/orgs', () => {
  let app: FastifyInstance;
  let db: ReturnType<typeof import('better-sqlite3')>;
  let orgRepo: OrgRepo;
  let teamRepo: TeamRepo;
  let membershipRepo: MembershipRepo;
  let authorizer: CedarAuthorizer;

  beforeAll(() => {
    authorizer = new CedarAuthorizer({
      policyPath: resolve(process.cwd(), 'policies/promptsheon.cedar'),
    });
    authorizer.load();
    installDefaultAuthorizer(authorizer);
  });

  beforeEach(async () => {
    const Database = (await import('better-sqlite3')).default;
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadAllMigrations());
    orgRepo = new OrgRepo(db);
    teamRepo = new TeamRepo(db);
    membershipRepo = new MembershipRepo(db);
    app = Fastify();
    app.addHook('preHandler', async (request) => {
      const type = request.headers['x-principal-type'];
      const id = request.headers['x-principal-id'];
      if (type === 'role' && typeof id === 'string') {
        request.principal = { type: 'Role', id, orgId: 'org-1', role: id };
      } else if (process.env['PROMPTSHEON_ALLOW_SYSTEM_ACTOR'] === 'true') {
        request.principal = { type: 'System', id: 'bootstrap' };
      }
    });
    registerErrorHandler(app);
    await app.register(async (instance) => {
      await registerOrgTeamRoutes(instance, { orgRepo, teamRepo, membershipRepo, auditChain: new AuditChain(db) });
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('admin principal passes the Cedar gate (POST /api/orgs → 201)', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/orgs',
      headers: {
        'x-principal-type': 'role',
        'x-principal-id': 'admin',
        'x-org-id': 'org-1',
      },
      payload: { name: 'Acme', slug: 'acme' },
    });
    expect(response.statusCode).toBe(201);
  });

  it('viewer principal is denied by the Cedar gate (POST /api/orgs → 403)', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/orgs',
      headers: {
        'x-principal-type': 'role',
        'x-principal-id': 'viewer',
        'x-org-id': 'org-1',
      },
      payload: { name: 'Acme', slug: 'acme' },
    });
    expect(response.statusCode).toBe(403);
    const body = response.json() as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
  });

  it('refuses a request with no principal instead of letting it through', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/orgs',
      payload: { name: 'Acme', slug: 'acme' },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: { code: 'UNAUTHENTICATED', message: 'authentication required' } });
  });

  it('System principal (override on) passes the gate', async () => {
    const prev = process.env['PROMPTSHEON_ALLOW_SYSTEM_ACTOR'];
    process.env['PROMPTSHEON_ALLOW_SYSTEM_ACTOR'] = 'true';
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/orgs',
        payload: { name: 'Acme2', slug: 'acme2' },
      });
      expect(response.statusCode).toBe(201);
    } finally {
      if (prev !== undefined) process.env['PROMPTSHEON_ALLOW_SYSTEM_ACTOR'] = prev;
      else delete process.env['PROMPTSHEON_ALLOW_SYSTEM_ACTOR'];
    }
  });
});

describe('Cedar gate for signed-in members', () => {
  const policyPath = resolve(process.cwd(), 'policies/promptsheon.cedar');

  /** Runs a gate for a member with `role`, resolved by the org context as in production. */
  async function decide(gate: ReturnType<typeof cedarGate>, role: 'admin' | 'editor' | 'approver' | 'viewer' | undefined): Promise<{ code: number; body: unknown }> {
    const app = Fastify();
    app.addHook('preHandler', async (request) => {
      if (role) {
        request.userId = 'user-1';
        request.orgContext = { userId: 'user-1', orgId: 'org-1', role };
      }
    });
    app.post('/gated', { preHandler: gate }, async () => ({ ok: true }));
    await app.ready();
    const response = await app.inject({ method: 'POST', url: '/gated' });
    await app.close();
    return { code: response.statusCode, body: response.json() };
  }

  it('lets a member through by the role they hold, and stops the roles the policy does not permit', async () => {
    const authorizer = new CedarAuthorizer({ policyPath });
    authorizer.load();
    const orgAdmin = cedarGate({ action: 'Org::Manage', authorizer });
    const mint = cedarGate({ action: 'Identity::Mint', authorizer });
    const sign = cedarGate({ action: 'Registry::Sign', authorizer });

    expect((await decide(orgAdmin, 'admin')).code).toBe(200);
    // Only an admin manages the organization and its members: an approver who could add members could make themselves admin.
    expect((await decide(orgAdmin, 'approver')).code).toBe(403);
    expect((await decide(orgAdmin, 'editor')).code).toBe(403);
    expect((await decide(mint, 'admin')).code).toBe(200);
    expect((await decide(mint, 'approver')).code).toBe(403);
    expect((await decide(sign, 'approver')).code).toBe(200);
    expect((await decide(sign, 'viewer')).code).toBe(403);
    // A user id that happens to equal a role name gains nothing from it.
    const named = Fastify();
    named.addHook('preHandler', async (request) => { request.orgContext = { userId: 'admin', orgId: 'org-1', role: 'viewer' }; });
    named.post('/gated', { preHandler: orgAdmin }, async () => ({ ok: true }));
    expect((await named.inject({ method: 'POST', url: '/gated' })).statusCode).toBe(403);
    await named.close();
  });

  it('denies every request while no policy is loaded', async () => {
    vi.resetModules();
    const fresh = await import('../../src/policy/gate.js');
    const previous = process.env['PROMPTSHEON_POLICY_FILE'];
    delete process.env['PROMPTSHEON_POLICY_FILE'];
    try {
      const result = await decide(fresh.cedarGate({ action: 'Budget::Create' }), 'admin');
      expect(result).toEqual({ code: 503, body: { error: { code: 'POLICY_UNAVAILABLE', message: 'authorization policy is not loaded' } } });
    } finally {
      if (previous !== undefined) process.env['PROMPTSHEON_POLICY_FILE'] = previous;
    }
  });
});
