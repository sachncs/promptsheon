import type Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalKms, VaultRepo } from '../src/repos/vault.js';
import { CostRollupRepo, OrgExportService } from '../src/repos/vault-extras.js';
import { SearchRepo } from '../src/repos/search.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { registerVaultRoutes } from '../src/routes/vault.js';
import { buildTestDb } from './helpers/db.js';
import { AuditChain } from '../src/audit/chain.js';

const ORG = 'org-1';
const ADMIN = 'admin-1';

describe('POST /api/vault/keys/rotate', () => {
  let db: Database.Database;
  let vault: VaultRepo;
  let app: FastifyInstance;
  let admin: boolean;

  beforeEach(async () => {
    db = buildTestDb();
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, 'One', 'one', '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z')").run(ORG);
    db.prepare("INSERT INTO users (id, email, name, created_at, updated_at) VALUES (?, 'admin@example.test', 'Admin', '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z')").run(ADMIN);
    vault = new VaultRepo(db, new LocalKms(db));
    admin = true;
    app = Fastify({ logger: false });
    app.addHook('preHandler', (request, _reply, done) => {
      request.userId = ADMIN;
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

  it('refuses a caller who is not an admin, and a body without a label, leaving the active key in place', async () => {
    const before = activeFingerprint();
    admin = false;
    const forbidden = await rotate({ label: 'quarterly' });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json()).toEqual({ error: { code: 'FORBIDDEN', message: 'admin only' } });

    admin = true;
    const invalid = await rotate({});
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json<{ error: { code: string } }>().error.code).toBe('VALIDATION_ERROR');
    expect(activeFingerprint()).toBe(before);
  });
});
