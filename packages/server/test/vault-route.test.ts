import type Database from 'better-sqlite3';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalKms, VaultRepo } from '../src/repos/vault.js';
import { CostRollupRepo, OrgExportService } from '../src/repos/vault-extras.js';
import { SearchRepo } from '../src/repos/search.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { registerVaultRoutes } from '../src/routes/vault.js';
import { buildTestDb } from './helpers/db.js';
import { AuditChain } from '../src/audit/chain.js';
import { platformOperatorCheck } from '../src/middleware/admin.js';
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
      platformOperator: (request) => platformOperatorCheck(operatorOrg)(request),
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

  it('admits the operator organization\'s admin and the development system principal, and no one else', () => {
    const check = platformOperatorCheck(ORG);
    expect(check(request({ orgContext: { userId: ADMIN, orgId: ORG, role: 'admin' } }))).toBe(true);
    expect(check(request({ principal: { type: 'System', id: 'development' } }))).toBe(true);
    expect(check(request({ orgContext: { userId: ADMIN, orgId: ORG, role: 'editor' } }))).toBe(false);
    expect(check(request({ orgContext: { userId: OTHER_ADMIN, orgId: OTHER_ORG, role: 'admin' } }))).toBe(false);
    expect(check(request({ agentOrgId: ORG }))).toBe(false);
    expect(check(request({}))).toBe(false);
  });

  it('admits no organization admin when no operator organization is configured', () => {
    expect(platformOperatorCheck(undefined)(request({ orgContext: { userId: ADMIN, orgId: ORG, role: 'admin' } }))).toBe(false);
  });
});
