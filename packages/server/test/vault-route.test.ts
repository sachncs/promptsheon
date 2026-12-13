import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, type MigrationSql } from '@promptsheon/shared';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalKms, VaultRepo } from '../src/repos/vault.js';
import { CostRollupRepo, OrgExportService } from '../src/repos/vault-extras.js';
import { SearchRepo } from '../src/repos/search.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { buildVaultRouteDeps, registerVaultRoutes } from '../src/routes/vault.js';
import { buildRepos } from '../src/repos/factory.js';
import { buildTestDb } from './helpers/db.js';
import { AuditChain } from '../src/audit/chain.js';
import { platformOperatorCheck } from '../src/middleware/admin.js';
import type { MemberRoleLookup } from '../src/middleware/effective-role.js';
import { MembershipRepo } from '../src/repos/org.js';
import type { OrgRole } from '@promptsheon/shared';
import type { OrgContext } from '../src/middleware/org-context.js';

const ORG = 'org-1';
const ADMIN = 'admin-1';
const OTHER_ORG = 'org-2';
const OTHER_ADMIN = 'admin-2';

describe('POST /api/vault/keys/rotate', () => {
  let db: Database.Database;
  let vault: VaultRepo;
  let app: FastifyInstance;
  let admin: boolean;
  /** The organization whose admins operate the platform (PROMPTSHEON_OPERATOR_ORG_ID); ORG unless a test changes it. */
  let operatorOrg: string | undefined;
  /** Who the request comes from; an admin of ORG unless a test changes it. */
  let caller: OrgContext | undefined;

  beforeEach(async () => {
    db = buildTestDb();
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, 'One', 'one', '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z')").run(ORG);
    db.prepare("INSERT INTO users (id, email, name, created_at, updated_at) VALUES (?, 'admin@example.test', 'Admin', '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z')").run(ADMIN);
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, 'Two', 'two', '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z')").run(OTHER_ORG);
    db.prepare("INSERT INTO users (id, email, name, created_at, updated_at) VALUES (?, 'other@example.test', 'Other', '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z')").run(OTHER_ADMIN);
    vault = new VaultRepo(db, new LocalKms(db));
    // As the server does at startup, so the keyring has an active wrapped key from the start.
    vault.secureKeyring();
    admin = true;
    operatorOrg = ORG;
    caller = { userId: ADMIN, orgId: ORG, role: 'admin' };
    app = Fastify({ logger: false });
    app.addHook('preHandler', (request, _reply, done) => {
      if (caller) {
        request.userId = caller.userId;
        request.orgContext = caller;
      }
      done();
    });
    registerErrorHandler(app);
    registerVaultRoutes(app, {
      vaultRepo: vault,
      orgExportService: new OrgExportService(db, vault),
      costRollupRepo: new CostRollupRepo(db),
      searchRepo: new SearchRepo(db),
      kms: vault.kms,
      auditChain: new AuditChain(db),
      adminOnly: () => admin,
      platformOperator: (request) => platformOperatorCheck(() => operatorOrg, (orgId, userId) => new MembershipRepo(db).findOrgRole(orgId, userId))(request),
      // These tests export nothing, so the directory is never written.
      exportDirectory: '/nonexistent/promptsheon-exports',
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });

  const rotate = (payload: object) => app.inject({ method: 'POST', url: '/api/vault/keys/rotate', payload });
  const activeFingerprint = (): string | undefined => vault.listKeyring().find((key) => key.active)?.fingerprint;
  /** The fingerprint of the key that sealed `sealed`: what precedes its first `:`. */
  const sealingKeyOf = (sealed: string): string => sealed.slice(0, sealed.indexOf(':'));

  it('makes a fresh key the only active one, still reads what the retired key sealed and stored, and seals anew under the fresh key', async () => {
    const retired = activeFingerprint();
    const sealedBefore = vault.seal('sealed-before');
    const stored = await app.inject({ method: 'POST', url: '/api/vault/secrets', payload: { organizationId: ORG, name: 'provider/key', value: 'stored-before' } });
    expect(stored.statusCode).toBe(201);
    expect(stored.json<{ fingerprint: string }>().fingerprint).toBe(retired);

    const response = await rotate({ label: 'quarterly' });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ key: Record<string, unknown>; reencrypted: number }>();
    expect(body.key).toMatchObject({ label: 'quarterly', active: true });
    expect(body.key).not.toHaveProperty('ciphertext');
    expect(body.key['fingerprint']).not.toBe(retired);
    expect(body.reencrypted).toBe(1);
    const keys = (await app.inject({ method: 'GET', url: '/api/vault/keys' })).json<Array<{ fingerprint: string; active: boolean }>>();
    expect(keys.filter((key) => key.active).map((key) => key.fingerprint)).toEqual([body.key['fingerprint']]);

    expect(vault.unseal(sealedBefore)).toBe('sealed-before');
    expect(sealingKeyOf(sealedBefore)).toBe(retired);
    expect(vault.resolve(ORG, 'provider/key')).toBe('stored-before');
    const listed = (await app.inject({ method: 'GET', url: `/api/vault/secrets?organizationId=${ORG}` })).json<Array<{ fingerprint: string }>>();
    expect(listed.map((secret) => secret.fingerprint)).toEqual([body.key['fingerprint']]);
    const sealedAfter = vault.seal('sealed-after');
    expect(sealingKeyOf(sealedAfter)).toBe(body.key['fingerprint']);
    expect(vault.unseal(sealedAfter)).toBe('sealed-after');
  });

  it('keeps reading a stored secret across two rotations, and leaves it on its key when asked not to re-encrypt', async () => {
    await app.inject({ method: 'POST', url: '/api/vault/secrets', payload: { organizationId: ORG, name: 'provider/key', value: 'kept' } });
    const sealedFirst = vault.seal('first');

    const first = await rotate({ label: 'second', reencrypt: false });
    expect(first.json<{ reencrypted: number }>().reencrypted).toBe(0);
    const second = await rotate({ label: 'third' });

    expect(second.statusCode).toBe(200);
    expect(vault.resolve(ORG, 'provider/key')).toBe('kept');
    expect(vault.unseal(sealedFirst)).toBe('first');
  });

  it('re-encrypts a secret stored before its key was recorded, and reads it before and after', async () => {
    vault.set(ORG, 'legacy/key', 'legacy-value', ADMIN);
    // Before the key was recorded, a secret's fingerprint was a hash of its value.
    db.prepare("UPDATE vault_secrets SET fingerprint = 'value-hash' WHERE name = 'legacy/key'").run();
    expect(vault.resolve(ORG, 'legacy/key')).toBe('legacy-value');

    const response = await rotate({ label: 'quarterly' });

    const next = response.json<{ key: { fingerprint: string }; reencrypted: number }>();
    expect(next.reencrypted).toBe(1);
    expect(vault.list(ORG).map((secret) => secret.fingerprint)).toEqual([next.key.fingerprint]);
    expect(vault.resolve(ORG, 'legacy/key')).toBe('legacy-value');
  });

  it('refuses a member of the operator organization who is only an editor, and a body without a label, leaving the active key in place', async () => {
    const before = activeFingerprint();
    caller = { userId: ADMIN, orgId: ORG, role: 'editor' };
    const forbidden = await rotate({ label: 'quarterly' });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json<{ error: { code: string } }>().error.code).toBe('OPERATOR_ONLY');

    caller = { userId: ADMIN, orgId: ORG, role: 'admin' };
    const invalid = await rotate({});
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json<{ error: { code: string } }>().error.code).toBe('VALIDATION_ERROR');
    expect(activeFingerprint()).toBe(before);
  });

  it('refuses another organization\'s admin both the keyring and a rotation, which would re-encrypt every organization\'s secrets', async () => {
    vault.set(ORG, 'provider/key', 'operator-secret', ADMIN);
    vault.set(OTHER_ORG, 'provider/key', 'tenant-secret', OTHER_ADMIN);
    const before = activeFingerprint();
    caller = { userId: OTHER_ADMIN, orgId: OTHER_ORG, role: 'admin' };

    const keys = await app.inject({ method: 'GET', url: '/api/vault/keys' });
    expect(keys.statusCode).toBe(403);
    expect(keys.json<{ error: { code: string } }>().error.code).toBe('OPERATOR_ONLY');
    expect(keys.body).not.toContain(before);
    const rotated = await rotate({ label: 'tenant-tries' });
    expect(rotated.statusCode).toBe(403);
    expect(rotated.json<{ error: { code: string; message: string } }>().error).toMatchObject({ code: 'OPERATOR_ONLY', message: expect.stringContaining('PROMPTSHEON_OPERATOR_ORG_ID') });

    expect(activeFingerprint()).toBe(before);
    expect([...vault.list(ORG), ...vault.list(OTHER_ORG)].map((secret) => secret.fingerprint)).toEqual([before, before]);
    expect(db.prepare("SELECT count(*) AS n FROM audit_entries WHERE action = 'vault.key_rotate'").get()).toEqual({ n: 0 });
  });

  it('lets no admin rotate over HTTP while no operator organization is configured', async () => {
    operatorOrg = undefined;
    const before = activeFingerprint();

    expect((await app.inject({ method: 'GET', url: '/api/vault/keys' })).statusCode).toBe(403);
    expect((await rotate({ label: 'quarterly' })).statusCode).toBe(403);
    expect(activeFingerprint()).toBe(before);
  });

  it('audits an operator\'s rotation as platform-wide, naming the operator organization and how many organizations it moved', async () => {
    vault.set(ORG, 'provider/key', 'operator-secret', ADMIN);
    vault.set(OTHER_ORG, 'provider/key', 'tenant-secret', OTHER_ADMIN);
    vault.set(OTHER_ORG, 'provider/other', 'tenant-other', OTHER_ADMIN);
    const retired = activeFingerprint();

    const response = await rotate({ label: 'quarterly' });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ key: { fingerprint: string }; reencrypted: number; organizations: number }>();
    expect(body).toMatchObject({ reencrypted: 3, organizations: 2 });
    const entry = db.prepare("SELECT user_id AS userId, details FROM audit_entries WHERE action = 'vault.key_rotate'").get() as { userId: string; details: string };
    expect(entry.userId).toBe(ADMIN);
    expect(JSON.parse(entry.details)).toEqual({
      scope: 'platform',
      operatorOrganizationId: ORG,
      label: 'quarterly',
      retiredFingerprint: retired,
      fingerprint: body.key.fingerprint,
      reencrypted: 3,
      organizations: 2,
    });
    expect(vault.resolve(OTHER_ORG, 'provider/other')).toBe('tenant-other');
  });

  it('lists only the caller\'s own organization\'s secrets, and none to a caller with no organization', async () => {
    vault.set(OTHER_ORG, 'provider/key', 'tenant-secret', OTHER_ADMIN);
    const list = (organizationId: string) => app.inject({ method: 'GET', url: `/api/vault/secrets?organizationId=${organizationId}` });

    const crossTenant = await list(OTHER_ORG);
    expect(crossTenant.statusCode).toBe(404);
    expect(crossTenant.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'organization not found' } });

    caller = undefined;
    const unscoped = await list(OTHER_ORG);
    expect(unscoped.statusCode).toBe(404);
    expect(unscoped.body).not.toContain('provider/key');
  });
});

describe('platformOperatorCheck', () => {
  const request = (fields: Partial<FastifyRequest>): FastifyRequest => fields as FastifyRequest;
  /** A membership lookup over `members`, keyed `${orgId}/${userId}`. */
  const memberships = (members: Record<string, OrgRole>): MemberRoleLookup => (orgId, userId) => members[`${orgId}/${userId}`] ?? null;
  const ADMIN_MEMBERSHIP = memberships({ [`${ORG}/${ADMIN}`]: 'admin', [`${OTHER_ORG}/${OTHER_ADMIN}`]: 'admin' });

  it('admits the operator organization\'s admin and the development system principal, and no one else', () => {
    const check = platformOperatorCheck(() => ORG, ADMIN_MEMBERSHIP);
    expect(check(request({ orgContext: { userId: ADMIN, orgId: ORG, role: 'admin' } }))).toBe(true);
    expect(check(request({ principal: { type: 'System', id: 'development' } }))).toBe(true);
    expect(check(request({ orgContext: { userId: ADMIN, orgId: ORG, role: 'editor' } }))).toBe(false);
    expect(check(request({ orgContext: { userId: OTHER_ADMIN, orgId: OTHER_ORG, role: 'admin' } }))).toBe(false);
    expect(check(request({ agentOrgId: ORG }))).toBe(false);
    expect(check(request({}))).toBe(false);
  });

  it('judges a caller outside organization context by its key and its current membership in the operator organization', () => {
    const check = platformOperatorCheck(() => ORG, ADMIN_MEMBERSHIP);
    expect(check(request({ principal: { type: 'User', id: ADMIN, orgId: ORG, role: 'admin' } }))).toBe(true);
    expect(check(request({ principal: { type: 'User', id: OTHER_ADMIN, orgId: OTHER_ORG, role: 'admin' } }))).toBe(false);
    expect(check(request({ principal: { type: 'User', id: ADMIN, orgId: ORG, role: 'editor' } }))).toBe(false);
  });

  it('refuses an admin key whose holder was removed from, or demoted in, the operator organization', () => {
    const adminKey = request({ principal: { type: 'User', id: ADMIN, orgId: ORG, role: 'admin' } });
    expect(platformOperatorCheck(() => ORG, memberships({}))(adminKey)).toBe(false);
    expect(platformOperatorCheck(() => ORG, memberships({ [`${ORG}/${ADMIN}`]: 'editor' }))(adminKey)).toBe(false);
  });

  it('admits no organization admin when no operator organization is configured', () => {
    expect(platformOperatorCheck(() => undefined, ADMIN_MEMBERSHIP)(request({ orgContext: { userId: ADMIN, orgId: ORG, role: 'admin' } }))).toBe(false);
  });
});

describe('vault routes as the server wires them (buildVaultRouteDeps)', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  /** Who the request comes from; none until a test sets it. */
  let caller: OrgContext | undefined;

  beforeEach(async () => {
    db = buildTestDb();
    for (const [org, slug] of [[ORG, 'one'], [OTHER_ORG, 'two']] as const) {
      db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z')").run(org, slug, slug);
    }
    for (const [user, email] of [[ADMIN, 'admin@example.test'], [OTHER_ADMIN, 'other@example.test']] as const) {
      db.prepare("INSERT INTO users (id, email, name, created_at, updated_at) VALUES (?, ?, 'User', '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z')").run(user, email);
    }
    caller = undefined;
    app = Fastify({ logger: false });
    app.addHook('preHandler', (request, _reply, done) => {
      if (caller) {
        request.userId = caller.userId;
        request.orgContext = caller;
      }
      done();
    });
    registerErrorHandler(app);
    // The same calls index.ts makes, with ORG as PROMPTSHEON_OPERATOR_ORG_ID.
    const repos = buildRepos(db);
    repos.vault.secureKeyring();
    registerVaultRoutes(app, buildVaultRouteDeps(repos, new AuditChain(db), () => ORG, '/nonexistent/promptsheon-exports'));
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });

  const index = (organizationId: string, kind: string, resourceId: string, title: string, body: string): void => {
    db.prepare('INSERT INTO search_index (organization_id, kind, resource_id, title, body) VALUES (?, ?, ?, ?, ?)')
      .run(organizationId, kind, resourceId, title, body);
  };
  const search = (query: string) => app.inject({ method: 'GET', url: `/api/search?${query}` });

  it('refuses an admin of an organization that is not the operator the keyring and a rotation, and lets the operator\'s admin do both', async () => {
    caller = { userId: OTHER_ADMIN, orgId: OTHER_ORG, role: 'admin' };
    const keys = await app.inject({ method: 'GET', url: '/api/vault/keys' });
    expect(keys.statusCode).toBe(403);
    expect(keys.json<{ error: { code: string } }>().error.code).toBe('OPERATOR_ONLY');
    const refused = await app.inject({ method: 'POST', url: '/api/vault/keys/rotate', payload: { label: 'tenant-tries' } });
    expect(refused.statusCode).toBe(403);
    expect(refused.json<{ error: { code: string } }>().error.code).toBe('OPERATOR_ONLY');
    expect(db.prepare("SELECT count(*) AS n FROM audit_entries WHERE action = 'vault.key_rotate'").get()).toEqual({ n: 0 });

    caller = { userId: ADMIN, orgId: ORG, role: 'admin' };
    expect((await app.inject({ method: 'GET', url: '/api/vault/keys' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/vault/keys/rotate', payload: { label: 'operator' } })).statusCode).toBe(200);
  });

  it('lists an organization\'s secret names and fingerprints to its admins only', async () => {
    caller = { userId: ADMIN, orgId: ORG, role: 'admin' };
    expect((await app.inject({ method: 'POST', url: '/api/vault/secrets', payload: { organizationId: ORG, name: 'provider/key', value: 'v' } })).statusCode).toBe(201);
    const list = () => app.inject({ method: 'GET', url: `/api/vault/secrets?organizationId=${ORG}` });

    const asAdmin = await list();
    expect(asAdmin.statusCode).toBe(200);
    expect(asAdmin.json<Array<{ name: string }>>().map((secret) => secret.name)).toEqual(['provider/key']);

    for (const role of ['editor', 'viewer'] as const) {
      caller = { userId: ADMIN, orgId: ORG, role };
      const refused = await list();
      expect(refused.statusCode).toBe(403);
      expect(refused.json()).toEqual({ error: { code: 'FORBIDDEN', message: 'admin only' } });
      expect(refused.body).not.toContain('provider/key');
    }
  });

  it('searches only the caller\'s organization\'s indexed rows, with or without a kind', async () => {
    index(ORG, 'manifest', 'm-own', 'Refund agent', 'handles refunds for one');
    index(OTHER_ORG, 'manifest', 'm-other', 'Refund agent', 'handles refunds for two');
    index(OTHER_ORG, 'audit', 'a-other', 'Refund issued', 'refund audit for two');

    caller = { userId: ADMIN, orgId: ORG, role: 'viewer' };
    const own = await search('q=refund');
    expect(own.statusCode).toBe(200);
    expect(own.json<Array<{ resourceId: string }>>().map((hit) => hit.resourceId)).toEqual(['m-own']);
    expect(own.body).not.toContain('for two');
    expect((await search('q=refund&type=audit')).json()).toEqual([]);

    caller = { userId: OTHER_ADMIN, orgId: OTHER_ORG, role: 'admin' };
    const other = await search('q=refund');
    expect(other.json<Array<{ resourceId: string }>>().map((hit) => hit.resourceId).sort()).toEqual(['a-other', 'm-other']);
    expect(other.body).not.toContain('for one');
    expect((await search('q=refund&type=audit')).json<Array<{ resourceId: string }>>().map((hit) => hit.resourceId)).toEqual(['a-other']);
  });

  it('refuses a search with no organization context instead of searching every organization', async () => {
    index(ORG, 'manifest', 'm-own', 'Refund agent', 'handles refunds');

    const unscoped = await search('q=refund');

    expect(unscoped.statusCode).toBe(401);
    expect(unscoped.json()).toEqual({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    expect(unscoped.body).not.toContain('m-own');
  });
});

describe('migration 125: search index rows name their organization', () => {
  const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'shared', 'db', 'migrations');
  const migrations: MigrationSql[] = readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.up.sql'))
    .map((file) => ({ version: parseInt(file.split('_')[0] ?? '', 10), name: file, up: readFileSync(join(migrationsDir, file), 'utf-8') }))
    .filter((migration) => migration.version !== 0)
    .sort((a, b) => a.version - b.version);

  it('rebuilds the index with an organization column and drops rows that name none', () => {
    const db = new Database(':memory:');
    try {
      applyMigrations(db, migrations.filter((migration) => migration.version < 125));
      db.prepare("INSERT INTO search_index (kind, resource_id, title, body) VALUES ('manifest', 'm1', 'Refund agent', 'no organization')").run();

      applyMigrations(db, migrations);

      const columns = (db.prepare('PRAGMA table_info(search_index)').all() as Array<{ name: string }>).map((column) => column.name);
      expect(columns).toEqual(['organization_id', 'kind', 'resource_id', 'title', 'body']);
      expect(db.prepare('SELECT count(*) AS n FROM search_index').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });
});
