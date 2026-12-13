import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerApiKeyRoutes } from '../src/routes/api-keys.js';
import { ApiKeyRepo } from '../src/repos/api-key.js';
import { AuditChain } from '../src/audit/chain.js';
import { applyMigrations } from '@promptsheon/shared';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerErrorHandler } from '../src/routes/error-handler.js';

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

describe('api-keys routes', () => {
  let db: ReturnType<typeof import('better-sqlite3')>;
  let app: FastifyInstance;
  let repo: ApiKeyRepo;
  let audit: AuditChain;

  beforeEach(async () => {
    db = (await import('better-sqlite3')).default(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadAllMigrations());
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-keys', 'Keys', 'keys', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run();
    db.prepare("INSERT INTO users (id, org_id, email, name, role, created_at, updated_at) VALUES ('u-keys-admin', 'org-keys', 'admin@keys.test', 'Admin', 'admin', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP), ('u-keys-target', 'org-keys', 'target@keys.test', 'Target', 'admin', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run();
    db.prepare("INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES ('org-keys', 'u-keys-admin', 'admin', CURRENT_TIMESTAMP), ('org-keys', 'u-keys-target', 'admin', CURRENT_TIMESTAMP)").run();
    repo = new ApiKeyRepo(db);
    audit = new AuditChain(db);
    app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('preHandler', (request, _reply, done) => {
      request.userId = 'u-keys-admin';
      request.orgContext = { userId: 'u-keys-admin', orgId: 'org-keys', role: 'admin' };
      done();
    });
    await app.register(async (instance) => {
      registerApiKeyRoutes(instance, { apiKeyRepo: repo, auditChain: audit });
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('creates an API key, returns plaintext once, then lists with prefix only', async () => {
    const create = await app.inject({ method: 'POST', url: '/api/api-keys', payload: { name: 'k1', role: 'reader' } });
    expect(create.statusCode).toBe(201);
    const body = create.json() as { key: string; keyPrefix: string; id: string; userId: string };
    expect(body.key).toMatch(/^pk_/);
    expect(body.keyPrefix).toBe(body.key.slice(0, 12));
    expect(body.userId).toBe('u-keys-admin');

    const list = await app.inject({ method: 'GET', url: '/api/api-keys' });
    const listBody = list.json() as { keys: Array<{ id: string; key: unknown }> };
    expect(listBody.keys[0]?.id).toBe(body.id);
    expect((listBody.keys[0] as { key: unknown }).key).toBeUndefined();
  });

  it('never serves the stored key hash, on creation or in the list', async () => {
    const create = await app.inject({ method: 'POST', url: '/api/api-keys', payload: { name: 'k-hash', role: 'reader' } });
    expect(create.statusCode).toBe(201);
    expect(create.json()).not.toHaveProperty('keyHash');

    const list = await app.inject({ method: 'GET', url: '/api/api-keys' });
    const keys = (list.json() as { keys: Array<Record<string, unknown>> }).keys;
    expect(keys).toHaveLength(1);
    for (const key of keys) expect(key).not.toHaveProperty('keyHash');
    expect(list.body).not.toContain(repo.listForOrg('org-keys')[0]?.keyHash);
  });

  it('issues a key to the caller when the body names them, and refuses one for any other member', async () => {
    const own = await app.inject({ method: 'POST', url: '/api/api-keys', payload: { name: 'own', userId: 'u-keys-admin', role: 'admin' } });
    expect(own.statusCode).toBe(201);
    expect(own.json()).toMatchObject({ userId: 'u-keys-admin', role: 'admin' });

    // Another admin of the same organization: a key in their name would let the caller act as them.
    const other = await app.inject({ method: 'POST', url: '/api/api-keys', payload: { name: 'impersonate', userId: 'u-keys-target', role: 'admin' } });
    expect(other.statusCode).toBe(403);
    expect(other.json()).toEqual({ error: { code: 'FORBIDDEN', message: expect.any(String) } });
    expect(db.prepare("SELECT COUNT(*) AS count FROM api_keys WHERE user_id = 'u-keys-target'").get()).toEqual({ count: 0 });
  });

  it('revokes an API key and writes an audit entry', async () => {
    const create = await app.inject({ method: 'POST', url: '/api/api-keys', payload: { name: 'k2', role: 'reader' } });
    const { id } = create.json() as { id: string };
    const del = await app.inject({ method: 'DELETE', url: `/api/api-keys/${id}` });
    expect(del.statusCode).toBe(204);
    expect(audit.verify().valid).toBe(true);
  });

  it('refuses to revoke another organization\'s key, even when its owner is also a member here', async () => {
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-other', 'Other', 'other', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run();
    db.prepare("INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES ('org-other', 'u-keys-target', 'admin', CURRENT_TIMESTAMP)").run();
    const foreign = repo.create({ userId: 'u-keys-target', organizationId: 'org-other', name: 'other-key', keyHash: 'hash-other', keyPrefix: 'pk_other', role: 'admin' });

    const del = await app.inject({ method: 'DELETE', url: `/api/api-keys/${foreign.id}` });

    expect(del.statusCode).toBe(404);
    expect(repo.findByKeyHash('hash-other')?.revoked).toBe(false);
  });

  it('returns 404 when revoking a missing key', async () => {
    const r = await app.inject({ method: 'DELETE', url: '/api/api-keys/missing' });
    expect(r.statusCode).toBe(404);
  });
});
