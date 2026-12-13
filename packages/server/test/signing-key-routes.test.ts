import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import type { OrgRole } from '@promptsheon/shared';
import { SigningKeyRepo, generateEd25519KeyPair } from '../src/repos/signing-key.js';
import { registerSigningRoutes, type SigningDeps } from '../src/routes/signing.js';

const ORG = 'org-signing';

describe('signing key routes', () => {
  let db: Database.Database;
  let repo: SigningKeyRepo;
  let app: FastifyInstance;
  let role: OrgRole;
  /** Whether requests carry an organization context; a test clears it to act as a caller without one. */
  let withOrg: boolean;

  beforeEach(async () => {
    db = new Database(':memory:');
    db.exec(`
      CREATE TABLE signing_keys (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        label TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        public_key_pem TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        deactivated_at TEXT
      )
    `);
    repo = new SigningKeyRepo(db);
    role = 'admin';
    withOrg = true;
    app = Fastify({ logger: false });
    app.addHook('preHandler', (request, _reply, done) => {
      request.userId = 'u-signing';
      if (withOrg) request.orgContext = { userId: 'u-signing', orgId: ORG, role };
      done();
    });
    // The key routes use only the key repository and the admin check. A caller without an
    // organization passes the admin check here, so only the route's own org scoping can stop it.
    const deps = {
      signingKeyRepo: repo,
      adminOnly: (request) => (request.orgContext ? request.orgContext.role === 'admin' : true),
    } satisfies Pick<SigningDeps, 'signingKeyRepo' | 'adminOnly'>;
    registerSigningRoutes(app, deps as SigningDeps);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  const upload = () => app.inject({
    method: 'POST',
    url: `/api/orgs/${ORG}/signing-keys`,
    payload: { organizationId: ORG, label: 'release key', publicKeyPem: generateEd25519KeyPair().publicKeyPem },
  });

  it('lets an admin register and deactivate a key', async () => {
    const created = await upload();
    expect(created.statusCode).toBe(201);
    const del = await app.inject({ method: 'DELETE', url: `/api/orgs/${ORG}/signing-keys/${created.json().id}` });
    expect(del.statusCode).toBe(200);
    expect(del.json().deactivatedAt).not.toBeNull();
  });

  it('refuses key registration and deactivation to non-admin members', async () => {
    const created = await upload();
    role = 'editor';
    expect((await upload()).statusCode).toBe(403);
    const del = await app.inject({ method: 'DELETE', url: `/api/orgs/${ORG}/signing-keys/${created.json().id}` });
    expect(del.statusCode).toBe(403);
    expect(repo.findById(created.json().id)?.deactivatedAt).toBeNull();
  });

  it('lists deactivated keys only on request', async () => {
    const kept = (await upload()).json();
    const retired = (await upload()).json();
    await app.inject({ method: 'DELETE', url: `/api/orgs/${ORG}/signing-keys/${retired.id}` });
    role = 'editor';

    const active = await app.inject({ method: 'GET', url: `/api/orgs/${ORG}/signing-keys` });
    expect(active.json().map((key: { id: string }) => key.id)).toEqual([kept.id]);

    const all = await app.inject({ method: 'GET', url: `/api/orgs/${ORG}/signing-keys?includeDeactivated=true` });
    expect(all.json().map((key: { id: string }) => key.id).sort()).toEqual([kept.id, retired.id].sort());

    const bad = await app.inject({ method: 'GET', url: `/api/orgs/${ORG}/signing-keys?includeDeactivated=yes` });
    expect(bad.statusCode).toBe(400);
  });
  it('deactivates no key for a caller without an organization context', async () => {
    const created = (await upload()).json() as { id: string };
    withOrg = false;
    const del = await app.inject({ method: 'DELETE', url: `/api/orgs/${ORG}/signing-keys/${created.id}` });
    expect(del.statusCode).toBe(404);
    expect(del.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'organization not found' } });
    expect(repo.findById(created.id)?.deactivatedAt).toBeNull();
  });

  it('neither lists nor registers keys for a caller without an organization context', async () => {
    const existing = (await upload()).json() as { id: string };
    withOrg = false;

    const list = await app.inject({ method: 'GET', url: `/api/orgs/${ORG}/signing-keys` });
    expect(list.statusCode).toBe(404);
    expect(list.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'organization not found' } });

    const created = await upload();
    expect(created.statusCode).toBe(404);
    expect(repo.list(ORG, true).map((key) => key.id)).toEqual([existing.id]);
  });

  it('answers 404 to a member who names another organization', async () => {
    const other = 'org-elsewhere';
    const list = await app.inject({ method: 'GET', url: `/api/orgs/${other}/signing-keys` });
    expect(list.statusCode).toBe(404);
    const created = await app.inject({
      method: 'POST',
      url: `/api/orgs/${other}/signing-keys`,
      payload: { organizationId: other, label: 'foreign', publicKeyPem: generateEd25519KeyPair().publicKeyPem },
    });
    expect(created.statusCode).toBe(404);
    expect(repo.list(other, true)).toEqual([]);
  });
});
