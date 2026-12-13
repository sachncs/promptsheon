import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerUserRoutes } from '../src/routes/users.js';
import { UserRepo } from '../src/repos/user.js';
import { AuditChain } from '../src/audit/chain.js';
import { applyMigrations } from '@promptsheon/shared';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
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

describe('users routes', () => {
  let db: ReturnType<typeof import('better-sqlite3')>;
  let app: FastifyInstance;
  let userRepo: UserRepo;
  let audit: AuditChain;

  beforeEach(async () => {
    db = (await import('better-sqlite3')).default(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadAllMigrations());
    userRepo = new UserRepo(db);
    audit = new AuditChain(db);
    app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('preHandler', (request, _reply, done) => {
      request.userId = 'u-admin';
      request.orgContext = testOrgContext('00000000-0000-4000-8000-000000000001', 'admin', 'u-admin');
      done();
    });
    await app.register(async (instance) => {
      registerUserRoutes(instance, { userRepo, auditChain: audit });
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('creates and lists a user', async () => {
    const create = await app.inject({ method: 'POST', url: '/api/users', payload: { email: 'a@b.com', name: 'Alice' } });
    expect(create.statusCode).toBe(201);
    const list = await app.inject({ method: 'GET', url: '/api/users' });
    expect(list.statusCode).toBe(200);
    const body = list.json() as { users: Array<{ id: string; email: string; name: string }> };
    expect(body.users.some((u) => u.email === 'a@b.com' && u.name === 'Alice')).toBe(true);
  });

  it('updates a user role and emits an audit entry', async () => {
    const create = await app.inject({ method: 'POST', url: '/api/users', payload: { email: 'b@c.com', name: 'Bob' } });
    const created = create.json() as { id: string };
    const update = await app.inject({ method: 'PUT', url: `/api/users/${created.id}/role`, payload: { role: 'admin' } });
    expect(update.statusCode).toBe(200);
    const verify = audit.verify();
    expect(verify.valid).toBe(true);
  });

  it('refuses to change the global role of a member whose home is another organization', async () => {
    const callerOrg = '00000000-0000-4000-8000-000000000001';
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, 'Caller', 'caller', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP), ('org-home-b', 'B', 'b', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run(callerOrg);
    db.prepare("INSERT INTO users (id, org_id, email, name, role, created_at, updated_at) VALUES ('u-b', 'org-home-b', 'b@b.test', 'B', 'reader', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run();
    db.prepare("INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, 'u-b', 'viewer', CURRENT_TIMESTAMP)").run(callerOrg);

    const update = await app.inject({ method: 'PUT', url: '/api/users/u-b/role', payload: { role: 'admin' } });

    expect(update.statusCode).toBe(403);
    expect(update.json()).toEqual({ error: { code: 'FOREIGN_USER', message: expect.any(String) } });
    expect(userRepo.findById('u-b')?.role).toBe('reader');
  });

  it('returns 404 for unknown user on role update', async () => {
    const r = await app.inject({ method: 'PUT', url: '/api/users/nope/role', payload: { role: 'admin' } });
    expect(r.statusCode).toBe(404);
  });
});
