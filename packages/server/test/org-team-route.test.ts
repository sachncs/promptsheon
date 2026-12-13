import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerOrgTeamRoutes } from '../src/routes/org-team.js';
import { AuditChain } from '../src/audit/chain.js';
import { OrgRepo, TeamRepo, MembershipRepo } from '../src/repos/org.js';
import { applyMigrations } from '@promptsheon/shared';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CedarAuthorizer, installDefaultAuthorizer } from '../src/policy/gate.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { testOrgContext } from './helpers/org-context.js';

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

/** The organization whose admin creates the organizations under test. */
const HOME_ORG = 'org-home';

describe('Org/Team CRUD routes', () => {
  let app: FastifyInstance;
  let db: ReturnType<typeof import('better-sqlite3')>;
  let orgRepo: OrgRepo;
  let teamRepo: TeamRepo;
  let membershipRepo: MembershipRepo;
  /** Organization the caller is authenticated in; unset means no organization context. */
  let callerOrgId: string | undefined;
  /** Organization an SVID agent credential is bound to; such a request has no member context. */
  let agentOrgId: string | undefined;
  /** Whether the request comes from the development System principal (auth disabled). */
  let systemPrincipal: boolean;

  /** Creates an org through the API and authenticates later requests as its admin. */
  async function createOrgAsCaller(slug: string): Promise<{ id: string }> {
    callerOrgId = HOME_ORG;
    const created = (await app.inject({ method: 'POST', url: '/api/orgs', payload: { name: slug.toUpperCase(), slug } })).json() as { id: string };
    callerOrgId = created.id;
    return created;
  }

  beforeEach(async () => {
    const Database = (await import('better-sqlite3')).default;
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadAllMigrations());
    orgRepo = new OrgRepo(db);
    teamRepo = new TeamRepo(db);
    membershipRepo = new MembershipRepo(db);
    callerOrgId = undefined;
    agentOrgId = undefined;
    systemPrincipal = false;
    // The routes are Cedar-gated, as in production, where the boot sequence installs the policy.
    const authorizer = new CedarAuthorizer({});
    authorizer.load();
    installDefaultAuthorizer(authorizer);
    app = Fastify();
    registerErrorHandler(app);
    app.addHook('preHandler', async (request) => {
      if (callerOrgId !== undefined) request.orgContext = testOrgContext(callerOrgId, 'admin');
      if (agentOrgId !== undefined) {
        request.agentOrgId = agentOrgId;
        request.orgContextBypass = true;
        request.principal = { type: 'Agent', id: 'spiffe://agent', orgId: agentOrgId, classification: 'internal' };
      }
      if (systemPrincipal) request.principal = { type: 'System', id: 'development' };
    });
    await app.register(async (instance) => {
      await registerOrgTeamRoutes(instance, { orgRepo, teamRepo, membershipRepo, auditChain: new AuditChain(db) });
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  describe('POST /api/orgs', () => {
    it('creates an org for an admin, and for no one without a verified caller', async () => {
      expect((await app.inject({ method: 'POST', url: '/api/orgs', payload: { name: 'Acme', slug: 'acme' } })).statusCode).toBe(401);
      callerOrgId = HOME_ORG;
      const response = await app.inject({ method: 'POST', url: '/api/orgs', payload: { name: 'Acme', slug: 'acme' } });
      expect(response.statusCode).toBe(201);
      const body = response.json() as { slug: string };
      expect(body.slug).toBe('acme');
    });

    it('rejects duplicate slug with 409', async () => {
      callerOrgId = HOME_ORG;
      await app.inject({ method: 'POST', url: '/api/orgs', payload: { name: 'A', slug: 'same' } });
      const response = await app.inject({ method: 'POST', url: '/api/orgs', payload: { name: 'B', slug: 'same' } });
      expect(response.statusCode).toBe(409);
    });

    it('returns 422 for invalid slug pattern', async () => {
      callerOrgId = HOME_ORG;
      const response = await app.inject({ method: 'POST', url: '/api/orgs', payload: { name: 'A', slug: 'INVALID!' } });
      expect(response.statusCode).toBe(422);
    });
  });

  describe('GET /api/orgs', () => {
    function seedOrgs(): void {
      db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-a', 'A', 'a', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP), ('org-b', 'B', 'b', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run();
    }
    async function listedIds(): Promise<{ status: number; ids: string[] }> {
      const response = await app.inject({ method: 'GET', url: '/api/orgs' });
      const body = response.json() as { orgs?: Array<{ id: string }> };
      return { status: response.statusCode, ids: (body.orgs ?? []).map((org) => org.id).sort() };
    }

    it('shows an SVID agent only the organization its credential is bound to', async () => {
      seedOrgs();
      agentOrgId = 'org-a';
      expect(await listedIds()).toEqual({ status: 200, ids: ['org-a'] });
    });

    it('lists organizations in the same shape as GET /api/orgs/:id, which the browser parses', async () => {
      seedOrgs();
      agentOrgId = 'org-a';
      const response = await app.inject({ method: 'GET', url: '/api/orgs' });
      expect(response.json()).toEqual({ orgs: [{ id: 'org-a', name: 'A', slug: 'a', createdAt: expect.any(String), updatedAt: expect.any(String) }] });
    });

    it('refuses a caller with no organization context instead of listing every organization', async () => {
      seedOrgs();
      const response = await app.inject({ method: 'GET', url: '/api/orgs' });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: { code: 'NO_ORG_CONTEXT', message: expect.any(String) } });
    });

    it('still lists every organization for the development System principal', async () => {
      seedOrgs();
      systemPrincipal = true;
      const listed = await listedIds();
      expect(listed.status).toBe(200);
      expect(listed.ids).toEqual(expect.arrayContaining(['org-a', 'org-b']));
    });
  });

  describe('GET /api/orgs/:id', () => {
    it('returns org by id', async () => {
      const created = await createOrgAsCaller('a');
      const response = await app.inject({ method: 'GET', url: `/api/orgs/${created.id}` });
      expect(response.statusCode).toBe(200);
    });

    it('returns 404 for missing', async () => {
      const response = await app.inject({ method: 'GET', url: '/api/orgs/nonexistent' });
      expect(response.statusCode).toBe(404);
    });

    it('returns 404 to a caller without an organization and to another organization', async () => {
      const orgA = await createOrgAsCaller('a');
      callerOrgId = undefined;
      expect((await app.inject({ method: 'GET', url: `/api/orgs/${orgA.id}` })).statusCode).toBe(404);
      await createOrgAsCaller('b');
      expect((await app.inject({ method: 'GET', url: `/api/orgs/${orgA.id}` })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: `/api/orgs/${orgA.id}/members` })).statusCode).toBe(404);
    });
  });

  describe('PUT /api/orgs/:id', () => {
    it('updates org name', async () => {
      const created = await createOrgAsCaller('a');
      const response = await app.inject({ method: 'PUT', url: `/api/orgs/${created.id}`, payload: { name: 'B' } });
      expect(response.statusCode).toBe(200);
      const body = response.json() as { name: string };
      expect(body.name).toBe('B');
    });
  });

  describe('Members', () => {
    it('adds, lists, removes an org member', async () => {
      const created = await createOrgAsCaller('a');
      db.prepare(`INSERT INTO users (id, org_id, email, name, role, created_at, updated_at) VALUES ('u1', '${created.id}', 'a@b.com', 'A', 'viewer', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
      const addRes = await app.inject({ method: 'POST', url: `/api/orgs/${created.id}/members`, payload: { userId: 'u1', role: 'editor' } });
      expect(addRes.statusCode).toBe(201);
      const listRes = await app.inject({ method: 'GET', url: `/api/orgs/${created.id}/members` });
      const body = listRes.json() as { members: Array<unknown> };
      expect(body.members.length).toBe(1);
      const delRes = await app.inject({ method: 'DELETE', url: `/api/orgs/${created.id}/members/u1` });
      expect(delRes.statusCode).toBe(204);
    });

    describe('last admin', () => {
      /** Seeds users homed in `orgId`, each a member with the given role. */
      const seedMembers = (orgId: string, members: Record<string, 'admin' | 'editor' | 'viewer'>): void => {
        for (const [userId, role] of Object.entries(members)) {
          db.prepare("INSERT INTO users (id, org_id, email, name, role, created_at, updated_at) VALUES (?, ?, ?, ?, 'reader', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)")
            .run(userId, orgId, `${userId}@org.test`, userId);
          membershipRepo.addOrgMember(orgId, userId, role);
        }
      };
      const LAST_ADMIN = { error: { code: 'LAST_ADMIN', message: expect.stringContaining('without an admin') } };

      it('refuses to remove the last admin, and keeps their membership', async () => {
        const created = await createOrgAsCaller('a');
        seedMembers(created.id, { 'u-admin': 'admin', 'u-editor': 'editor' });

        const removed = await app.inject({ method: 'DELETE', url: `/api/orgs/${created.id}/members/u-admin` });

        expect(removed.statusCode).toBe(409);
        expect(removed.json()).toEqual(LAST_ADMIN);
        expect(membershipRepo.findOrgRole(created.id, 'u-admin')).toBe('admin');
      });

      it('refuses to demote the last admin to any lower role', async () => {
        const created = await createOrgAsCaller('a');
        seedMembers(created.id, { 'u-admin': 'admin' });

        for (const role of ['approver', 'editor', 'viewer'] as const) {
          const demoted = await app.inject({ method: 'POST', url: `/api/orgs/${created.id}/members`, payload: { userId: 'u-admin', role } });
          expect(demoted.statusCode).toBe(409);
          expect(demoted.json()).toEqual(LAST_ADMIN);
        }
        expect(membershipRepo.findOrgRole(created.id, 'u-admin')).toBe('admin');
      });

      it('lets an admin be removed or demoted while another admin remains', async () => {
        const created = await createOrgAsCaller('a');
        seedMembers(created.id, { 'u-first': 'admin', 'u-second': 'admin' });

        const demoted = await app.inject({ method: 'POST', url: `/api/orgs/${created.id}/members`, payload: { userId: 'u-first', role: 'viewer' } });
        expect(demoted.statusCode).toBe(201);
        expect(demoted.json()).toMatchObject({ orgId: created.id, userId: 'u-first', role: 'viewer' });

        // u-second is now the last admin.
        const removed = await app.inject({ method: 'DELETE', url: `/api/orgs/${created.id}/members/u-second` });
        expect(removed.statusCode).toBe(409);
        expect((await app.inject({ method: 'DELETE', url: `/api/orgs/${created.id}/members/u-first` })).statusCode).toBe(204);
      });
    });

    it('refuses to pull in a user whose home is another organization', async () => {
      const created = await createOrgAsCaller('a');
      db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-elsewhere', 'Elsewhere', 'elsewhere', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run();
      db.prepare("INSERT INTO users (id, org_id, email, name, role, created_at, updated_at) VALUES ('u-foreign', 'org-elsewhere', 'f@elsewhere.test', 'F', 'reader', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run();

      const addRes = await app.inject({ method: 'POST', url: `/api/orgs/${created.id}/members`, payload: { userId: 'u-foreign', role: 'viewer' } });

      expect(addRes.statusCode).toBe(404);
      expect(addRes.json()).toEqual({ error: { code: 'NOT_FOUND', message: expect.any(String) } });
      expect(membershipRepo.findOrgsForUser('u-foreign')).toEqual([]);
    });

    it('changes the role of a user who already belongs to the organization through a membership', async () => {
      const created = await createOrgAsCaller('a');
      db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-elsewhere', 'Elsewhere', 'elsewhere', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run();
      db.prepare("INSERT INTO users (id, org_id, email, name, role, created_at, updated_at) VALUES ('u-linked', 'org-elsewhere', 'l@elsewhere.test', 'L', 'reader', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run();
      membershipRepo.addOrgMember(created.id, 'u-linked', 'viewer');

      const addRes = await app.inject({ method: 'POST', url: `/api/orgs/${created.id}/members`, payload: { userId: 'u-linked', role: 'editor' } });

      expect(addRes.statusCode).toBe(201);
      expect(membershipRepo.userHasOrgRole('u-linked', created.id, ['editor'])).toBe(true);
    });

    it('returns 404 when removing non-existent member', async () => {
      const created = await createOrgAsCaller('a');
      const response = await app.inject({ method: 'DELETE', url: `/api/orgs/${created.id}/members/nonexistent` });
      expect(response.statusCode).toBe(404);
    });
  });

  describe('Teams', () => {
    it('adds and lists teams', async () => {
      const org = await createOrgAsCaller('a');
      const createRes = await app.inject({ method: 'POST', url: `/api/orgs/${org.id}/teams`, payload: { name: 'Eng' } });
      expect(createRes.statusCode).toBe(201);
      const listRes = await app.inject({ method: 'GET', url: `/api/orgs/${org.id}/teams` });
      const body = listRes.json() as { teams: Array<{ name: string }> };
      expect(body.teams).toHaveLength(1);
      expect(body.teams[0].name).toBe('Eng');
    });
  });
});