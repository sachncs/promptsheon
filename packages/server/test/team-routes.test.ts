import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, type OrgRole } from '@promptsheon/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerTeamRoutes } from '../src/routes/team.js';
import { TeamRepo, SsoConfigRepo } from '../src/repos/team.js';
import { UserRepo } from '../src/repos/user.js';
import { MembershipRepo } from '../src/repos/org.js';
import { AuditChain } from '../src/audit/chain.js';
import { LocalKms, VaultRepo } from '../src/repos/vault.js';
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

function openDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applyMigrations(db, loadAllMigrations());
  return db;
}

function buildApp(role: OrgRole): { app: FastifyInstance; db: Database.Database; vaultRepo: VaultRepo } {
  const db = openDb();
  const teamRepo = new TeamRepo(db);
  const ssoRepo = new SsoConfigRepo(db);
  const userRepo = new UserRepo(db);
  const membershipRepo = new MembershipRepo(db);
  const audit = new AuditChain(db);
  const vaultRepo = new VaultRepo(db, new LocalKms(db));
  db.prepare(
    `INSERT OR IGNORE INTO orgs (id, name, slug, created_at, updated_at)
     VALUES ('00000000-0000-4000-8000-000000000001', 'Test Org', 'test-org', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
  ).run();
  db.prepare(
    `INSERT OR IGNORE INTO users (id, email, name, role, created_at, updated_at)
     VALUES ('u-test', 'test@example.com', 'Test User', 'admin', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
  ).run();
  const app = Fastify({ logger: false });
  app.addHook('preHandler', (request, _reply, done) => {
    request.userId = 'u-test';
    request.orgContext = testOrgContext('00000000-0000-4000-8000-000000000001', role);
    done();
  });
  registerTeamRoutes(app, {
    teamRepo,
    ssoConfigRepo: ssoRepo,
    auditChain: audit,
    scimBearerToken: 'test-scim-token',
    userRepo,
    membershipRepo,
    vaultRepo,
  });
  return { app, db, vaultRepo };
}

describe('Team + SCIM routes', () => {
  it('does not allow an active org member to address another org by id', async () => {
    const { app } = buildApp('admin');
    const response = await app.inject({ method: 'GET', url: '/api/orgs/org-other/teams' });
    expect(response.statusCode).toBe(404);
  });

  describe('teams CRUD', () => {
    it('admin can create + list teams', async () => {
      const { app, db } = buildApp('admin');
      const r1 = await app.inject({
        method: 'POST',
        url: '/api/teams',
        payload: { name: 'Core', slug: 'core', description: 'core team' },
      });
      if (r1.statusCode !== 201) {
        process.stderr.write('r1 body: ' + r1.body + '\n');
      }
      expect(r1.statusCode).toBe(201);
      const team = r1.json() as { id: string; slug: string };
      expect(team.slug).toBe('core');

      const r2 = await app.inject({ method: 'GET', url: '/api/teams' });
      const body = r2.json() as { items: Array<unknown> };
      expect(body.items.length).toBe(1);
      expect(db.prepare('SELECT COUNT(*) AS c FROM teams').get()).toEqual({ c: 1 });
    });

    it('viewer cannot create a team', async () => {
      const { app } = buildApp('viewer');
      const r = await app.inject({
        method: 'POST',
        url: '/api/teams',
        payload: { name: 'X', slug: 'x' },
      });
      expect(r.statusCode).toBe(403);
    });

    it('rejects bad slug format', async () => {
      const { app } = buildApp('admin');
      const r = await app.inject({
        method: 'POST',
        url: '/api/teams',
        payload: { name: 'X', slug: 'Has Space' },
      });
      expect(r.statusCode).toBe(422);
    });

    it('rejects a blank team route parameter', async () => {
      const { app } = buildApp('admin');
      const response = await app.inject({
        method: 'POST',
        url: '/api/teams/%20/members',
        payload: { userId: 'u1' },
      });
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    });
  });

  describe('team membership', () => {
    it('rejects membership changes for a team in another organization', async () => {
      const { app, db } = buildApp('admin');
      db.prepare(`INSERT INTO orgs (id,name,slug,created_at,updated_at) VALUES ('org-other','Other','other',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`).run();
      db.prepare(`INSERT INTO teams (id,org_id,organisation_id,name,slug,description,created_at,updated_at) VALUES ('foreign-team','org-other','org-other','Foreign','foreign','',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`).run();
      const response = await app.inject({
        method: 'POST',
        url: '/api/teams/foreign-team/members',
        payload: { userId: 'u1', role: 'member' },
      });
      expect(response.statusCode).toBe(404);
    });

    it('admin can add and remove members', async () => {
      const { app, db } = buildApp('admin');
      await db.prepare(
        `INSERT OR IGNORE INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-1','Org 1','org-1',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
      ).run();
      await db.prepare(
        `INSERT INTO users (id, email, name, role, org_id, created_at, updated_at) VALUES ('u1', 'a@b.test', 'A', 'member', '00000000-0000-4000-8000-000000000001', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      ).run();

      await db.prepare(
        `INSERT INTO teams (id, org_id, organisation_id, name, slug, description, created_at, updated_at) VALUES ('t1','00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','Core','core','',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
      ).run();
      const add = await app.inject({
        method: 'POST',
        url: '/api/teams/t1/members',
        payload: { userId: 'u1', role: 'admin' },
      });
      expect(add.statusCode).toBe(201);
      const list = db.prepare('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?').get('t1', 'u1') as { role: string } | undefined;
      expect(list?.role).toBe('admin');

      const remove = await app.inject({
        method: 'DELETE',
        url: '/api/teams/t1/members/u1',
      });
      expect(remove.statusCode).toBe(204);
      expect(db.prepare('SELECT COUNT(*) AS c FROM team_members').get()).toEqual({ c: 0 });
    });

    it('refuses to add a user of another organization to a team', async () => {
      const { app, db } = buildApp('admin');
      db.prepare(`INSERT OR IGNORE INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-2','Org 2','org-2',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`).run();
      db.prepare(`INSERT INTO users (id, email, name, role, org_id, created_at, updated_at) VALUES ('u-other', 'o@b.test', 'O', 'member', 'org-2', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run();
      db.prepare(`INSERT INTO teams (id, org_id, organisation_id, name, slug, description, created_at, updated_at) VALUES ('t1','00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','Core','core','',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`).run();
      const add = await app.inject({ method: 'POST', url: '/api/teams/t1/members', payload: { userId: 'u-other', role: 'member' } });
      expect(add.statusCode).toBe(404);
      expect(db.prepare('SELECT COUNT(*) AS c FROM team_members').get()).toEqual({ c: 0 });
    });
  });

  describe('SCIM 2.0 provisioning', () => {
    it('rejects unauthenticated requests', async () => {
      const { app } = buildApp('admin');
      const r = await app.inject({ method: 'GET', url: '/api/scim/v2/Users' });
      expect(r.statusCode).toBe(401);
    });

    it('accepts requests with the SCIM bearer token', async () => {
      const { app } = buildApp('admin');
      const r = await app.inject({
        method: 'POST',
        url: '/api/scim/v2/Users',
        headers: { authorization: 'Bearer test-scim-token' },
        payload: {
          userName: 'alice',
          emails: [{ value: 'alice@corp.test', primary: true }],
          active: true,
        },
      });
      expect(r.statusCode).toBe(201);
      const body = r.json() as { id: string; schemas: string[] };
      expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(body.schemas).toContain('urn:ietf:params:scim:schemas:core:2.0:User');
    });

    it('provisions this organization\'s own user for an address another organization uses, without linking or revealing it', async () => {
      const { app, db } = buildApp('admin');
      db.prepare(`INSERT OR IGNORE INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-2','Org 2','org-2',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`).run();
      db.prepare(`INSERT INTO users (id, email, name, role, org_id, created_at, updated_at) VALUES ('u-other', 'victim@corp.test', 'V', 'member', 'org-2', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run();
      const r = await app.inject({
        method: 'POST', url: '/api/scim/v2/Users', headers: { authorization: 'Bearer test-scim-token' },
        payload: { userName: 'victim', emails: [{ value: 'victim@corp.test', primary: true }], active: true },
      });
      expect(r.statusCode).toBe(201);
      const provisioned = r.json() as { id: string; displayName: string };
      expect(provisioned.id).not.toBe('u-other');
      expect(provisioned.displayName).toBe('victim');
      expect(db.prepare("SELECT COUNT(*) AS c FROM org_members WHERE user_id = 'u-other'").get()).toEqual({ c: 0 });
      expect(db.prepare('SELECT org_id FROM users WHERE id = ?').get(provisioned.id)).toEqual({ org_id: '00000000-0000-4000-8000-000000000001' });
    });

    it('refuses every request, the old development fallback included, when no SCIM token is configured', async () => {
      const db = openDb();
      const app = Fastify({ logger: false });
      app.addHook('preHandler', (request, _reply, done) => {
        request.agentOrgId = '00000000-0000-4000-8000-000000000001';
        done();
      });
      registerTeamRoutes(app, {
        teamRepo: new TeamRepo(db),
        ssoConfigRepo: new SsoConfigRepo(db),
        auditChain: new AuditChain(db),
        scimBearerToken: undefined,
        userRepo: new UserRepo(db),
        membershipRepo: new MembershipRepo(db),
      });
      const r = await app.inject({
        method: 'POST', url: '/api/scim/v2/Users', headers: { authorization: 'Bearer dev-scim-token' },
        payload: { userName: 'mallory', emails: [{ value: 'mallory@corp.test', primary: true }], roles: ['admin'] },
      });
      expect(r.statusCode).toBe(401);
      expect(db.prepare("SELECT COUNT(*) AS c FROM users WHERE email = 'mallory@corp.test'").get()).toEqual({ c: 0 });
    });

    describe('last admin', () => {
      const ORG = '00000000-0000-4000-8000-000000000001';
      const SCIM = { authorization: 'Bearer test-scim-token' };
      const provision = (app: FastifyInstance, email: string, roles: string[]) => app.inject({
        method: 'POST', url: '/api/scim/v2/Users', headers: SCIM,
        payload: { userName: email, emails: [{ value: email, primary: true }], roles },
      });
      const roleOf = (db: Database.Database, userId: string): unknown =>
        (db.prepare('SELECT role FROM org_members WHERE org_id = ? AND user_id = ?').get(ORG, userId) as { role: string } | undefined)?.role;

      it('refuses to deactivate, delete or demote the last admin', async () => {
        const { app, db } = buildApp('admin');
        const admin = (await provision(app, 'boss@corp.test', ['admin'])).json() as { id: string };

        const patched = await app.inject({
          method: 'PATCH', url: `/api/scim/v2/Users/${admin.id}`, headers: SCIM,
          payload: { Operations: [{ op: 'replace', path: 'active', value: false }] },
        });
        expect(patched.statusCode).toBe(409);
        expect(patched.json()).toMatchObject({ error: { code: 'LAST_ADMIN' } });

        const deleted = await app.inject({ method: 'DELETE', url: `/api/scim/v2/Users/${admin.id}`, headers: SCIM });
        expect(deleted.statusCode).toBe(409);

        const demoted = await provision(app, 'boss@corp.test', []);
        expect(demoted.statusCode).toBe(409);

        expect(roleOf(db, admin.id)).toBe('admin');
      });

      it('deactivates an admin while another admin remains, and keeps an active member\'s role on reactivation', async () => {
        const { app, db } = buildApp('admin');
        const first = (await provision(app, 'first@corp.test', ['admin'])).json() as { id: string };
        const second = (await provision(app, 'second@corp.test', ['admin'])).json() as { id: string };

        const reactivated = await app.inject({
          method: 'PATCH', url: `/api/scim/v2/Users/${second.id}`, headers: SCIM,
          payload: { Operations: [{ op: 'replace', path: 'active', value: true }] },
        });
        expect(reactivated.statusCode).toBe(200);
        expect(roleOf(db, second.id)).toBe('admin');

        const deactivated = await app.inject({
          method: 'PATCH', url: `/api/scim/v2/Users/${first.id}`, headers: SCIM,
          payload: { Operations: [{ op: 'replace', path: 'active', value: false }] },
        });
        expect(deactivated.statusCode).toBe(200);
        expect(roleOf(db, first.id)).toBeUndefined();
      });
    });

    it('rejects requests with the wrong SCIM bearer token', async () => {
      const { app } = buildApp('admin');
      const r = await app.inject({
        method: 'GET',
        url: '/api/scim/v2/Users',
        headers: { authorization: 'Bearer wrong-token' },
      });
      expect(r.statusCode).toBe(401);
    });

    it('rejects POST without at least one email', async () => {
      const { app } = buildApp('admin');
      const r = await app.inject({
        method: 'POST',
        url: '/api/scim/v2/Users',
        headers: { authorization: 'Bearer test-scim-token' },
        payload: { userName: 'bob' },
      });
      // Zod rejects the missing emails array with 422.
      expect([400, 422]).toContain(r.statusCode);
    });

    it('persists users, supports pagination, and deactivates an org membership', async () => {
      const { app, db } = buildApp('admin');
      const headers = { authorization: 'Bearer test-scim-token' };
      const created = await app.inject({
        method: 'POST',
        url: '/api/scim/v2/Users',
        headers,
        payload: { userName: 'carol', emails: [{ value: 'carol@corp.test', primary: true }] },
      });
      const userId = (created.json() as { id: string }).id;
      const listed = await app.inject({ method: 'GET', url: '/api/scim/v2/Users?startIndex=1&count=1', headers });
      expect(listed.statusCode).toBe(200);
      expect((listed.json() as { totalResults: number; Resources: Array<{ id: string }> }).totalResults).toBe(1);

      const patched = await app.inject({
        method: 'PATCH',
        url: `/api/scim/v2/Users/${userId}`,
        headers,
        payload: { Operations: [{ op: 'replace', path: 'active', value: false }] },
      });
      expect(patched.statusCode).toBe(200);
      expect((patched.json() as { active: boolean }).active).toBe(false);
      expect(db.prepare('SELECT COUNT(*) AS c FROM org_members WHERE user_id = ?').get(userId)).toEqual({ c: 0 });
    });
  });

  describe('SSO config', () => {
    it('admin can set the OIDC config; secret is not echoed back', async () => {
      const { app, db, vaultRepo } = buildApp('admin');
      const r = await app.inject({
        method: 'POST',
        url: '/api/auth/oidc/config',
        payload: {
          provider: 'okta',
          issuer: 'https://corp.okta.com',
          clientId: 'client-abc',
          clientSecret: 'super-secret',
        },
      });
      expect(r.statusCode).toBe(200);
      const stored = db
        .prepare(
          `SELECT client_secret_encrypted FROM sso_configs WHERE organization_id = ?`,
        )
        .get('00000000-0000-4000-8000-000000000001') as { client_secret_encrypted: string };
      expect(stored.client_secret_encrypted).not.toBe('super-secret');
      expect(stored.client_secret_encrypted).toBe(
        'vault://00000000-0000-4000-8000-000000000001/oidc-client-secret',
      );
      expect(vaultRepo.resolve('00000000-0000-4000-8000-000000000001', 'oidc-client-secret')).toBe('super-secret');
      const get = await app.inject({ method: 'GET', url: '/api/auth/oidc/config' });
      expect(get.statusCode).toBe(200);
      const config = get.json() as { configured: boolean; clientSecretEncrypted?: string; clientSecret?: string };
      expect(config.configured).toBe(true);
      expect(config.clientSecret).toBeUndefined();
    });
  });
});
