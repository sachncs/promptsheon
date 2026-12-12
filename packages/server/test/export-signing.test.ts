import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { applyMigrations, type MigrationSql } from '@promptsheon/shared';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXPORT_SIGNATURE_HEADERS, ExportSigner, loadExportSigner, parseRetiredVerificationKeys, type ExportVerificationKey } from '../src/audit/export-signer.js';
import { AuditChain } from '../src/audit/chain.js';
import { EvidenceRepo } from '../src/repos/evidence.js';
import { fingerprintSpki, generateEd25519KeyPair } from '../src/repos/signing-key.js';
import { registerEvidenceRoutes } from '../src/routes/evidence.js';
import { registerAuditReportRoutes } from '../src/routes/audit-report.js';
import { loadConfig } from '../src/config/env.js';
import { testOrgContext } from './helpers/org-context.js';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'shared', 'db', 'migrations');
const migrations: MigrationSql[] = readdirSync(migrationsDir)
  .filter((file) => file.endsWith('.up.sql'))
  .map((file) => ({ version: Number.parseInt(file.split('_')[0] ?? '0', 10), name: file, up: readFileSync(join(migrationsDir, file), 'utf8') }))
  .sort((left, right) => left.version - right.version);

const keys = generateEd25519KeyPair();

/** True when `signature` (base64) is a valid Ed25519 signature of `body` under `publicKeyPem`. */
function verifies(body: string | Buffer, signature: string, publicKeyPem: string): boolean {
  return verify(null, typeof body === 'string' ? Buffer.from(body, 'utf8') : body, publicKeyPem, Buffer.from(signature, 'base64'));
}

async function buildApp(signer: ExportSigner | undefined): Promise<{ app: FastifyInstance; db: Database.Database }> {
  const db = new Database(':memory:');
  applyMigrations(db, migrations);
  db.prepare(`INSERT INTO orgs (id,name,slug,created_at,updated_at) VALUES ('org-1','O','o',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`).run();
  new EvidenceRepo(db).append({ eventType: 'execution.started', organizationId: 'org-1', correlationId: 'c1', traceId: 'trace-1', payload: { ok: true } });
  const audit = new AuditChain(db);
  audit.append({ userId: 'u-test', action: 'workspace.create', resource: 'workspace', details: '{}', resourceKind: 'workspace', resourceId: 'w-1' });
  const app = Fastify({ logger: false });
  app.addHook('preHandler', async (request) => {
    request.userId = 'u-test';
    request.orgContext = testOrgContext('org-1', 'admin');
  });
  registerEvidenceRoutes(app, { repo: new EvidenceRepo(db), requireAdmin: () => async () => undefined, exportSigner: signer });
  registerAuditReportRoutes(app, { auditChain: audit, exportSigner: signer });
  await app.ready();
  return { app, db };
}

describe('ExportSigner', () => {
  it('signs with an Ed25519 key and publishes the matching public key and fingerprint', () => {
    const signer = ExportSigner.fromPrivateKeyPem(keys.privateKeyPem);
    expect(signer.verificationKey).toEqual({ algorithm: 'ed25519', keyId: fingerprintSpki(keys.publicKeyPem), publicKeyPem: keys.publicKeyPem });
    const signature = signer.sign('{"a":1}');
    expect(verifies('{"a":1}', signature, keys.publicKeyPem)).toBe(true);
    expect(verifies('{"a":2}', signature, keys.publicKeyPem)).toBe(false);
  });

  it('refuses keys that are not Ed25519 private keys, without echoing the key text', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    expect(() => ExportSigner.fromPrivateKeyPem(rsa)).toThrow(/must be Ed25519, not rsa/);
    expect(() => ExportSigner.fromPrivateKeyPem(keys.publicKeyPem)).toThrow(/not a PEM private key/);
    const garbage = 'not-a-key-SECRETMARKER';
    expect(() => ExportSigner.fromPrivateKeyPem(garbage)).toThrow(/not a PEM private key/);
    try {
      ExportSigner.fromPrivateKeyPem(garbage);
    } catch (error) {
      expect(String(error)).not.toContain('SECRETMARKER');
    }
  });

  it('keeps the private key out of serialization and inspection', () => {
    const signer = ExportSigner.fromPrivateKeyPem(keys.privateKeyPem);
    const body = keys.privateKeyPem.split('\n')[1] ?? '';
    expect(body.length).toBeGreaterThan(10);
    expect(JSON.stringify(signer)).not.toContain(body);
    expect(inspect(signer, { depth: 5, showHidden: true })).not.toContain(body);
    expect(JSON.stringify(signer)).not.toContain('PRIVATE KEY');
  });
});

describe('loadExportSigner', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'export-signing-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads the key file named by the configuration', async () => {
    const file = join(dir, 'export.pem');
    await writeFile(file, keys.privateKeyPem, { mode: 0o600 });
    const signer = await loadExportSigner({ privateKeyFile: file });
    expect(signer.verificationKey.publicKeyPem).toBe(keys.publicKeyPem);
  });

  it('names the variable and path when the file is missing or malformed', async () => {
    await expect(loadExportSigner({ privateKeyFile: join(dir, 'missing.pem') })).rejects.toThrow(/PROMPTSHEON_EXPORT_SIGNING_KEY_FILE: cannot read .*missing\.pem \(ENOENT\)/);
    const bad = join(dir, 'bad.pem');
    await writeFile(bad, 'SECRETMARKER');
    const failure = await loadExportSigner({ privateKeyFile: bad }).catch((error: unknown) => error);
    expect(String(failure)).toMatch(/PROMPTSHEON_EXPORT_SIGNING_KEY_FILE: the export signing key is not a PEM private key/);
    expect(String(failure)).not.toContain('SECRETMARKER');
  });

  it('is configured from PROMPTSHEON_EXPORT_SIGNING_KEY_FILE and absent when it is unset', () => {
    const previous = process.env['PROMPTSHEON_EXPORT_SIGNING_KEY_FILE'];
    try {
      process.env['PROMPTSHEON_EXPORT_SIGNING_KEY_FILE'] = '/run/secrets/export.pem';
      expect(loadConfig().exportSigning).toEqual({ privateKeyFile: '/run/secrets/export.pem' });
      delete process.env['PROMPTSHEON_EXPORT_SIGNING_KEY_FILE'];
      expect(loadConfig().exportSigning).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env['PROMPTSHEON_EXPORT_SIGNING_KEY_FILE'];
      else process.env['PROMPTSHEON_EXPORT_SIGNING_KEY_FILE'] = previous;
    }
  });
});

describe('signed compliance exports', () => {
  for (const url of ['/api/evidence/export', '/api/audit/report']) {
    it(`${url} carries a detached signature over the exact body, and tampering is detected`, async () => {
      const { app, db } = await buildApp(ExportSigner.fromPrivateKeyPem(keys.privateKeyPem));
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toBe('application/json; charset=utf-8');
      const signature = String(response.headers[EXPORT_SIGNATURE_HEADERS.signature]);
      expect(response.headers[EXPORT_SIGNATURE_HEADERS.algorithm]).toBe('ed25519');
      expect(response.headers[EXPORT_SIGNATURE_HEADERS.keyId]).toBe(fingerprintSpki(keys.publicKeyPem));

      const key = await app.inject({ method: 'GET', url: '/api/evidence/signing-key' });
      expect(key.statusCode).toBe(200);
      const { publicKeyPem, keyId } = key.json() as { publicKeyPem: string; keyId: string };
      expect(keyId).toBe(response.headers[EXPORT_SIGNATURE_HEADERS.keyId]);

      const body = response.rawPayload;
      expect(verifies(body, signature, publicKeyPem)).toBe(true);
      // One changed byte in the exported document, a re-serialized copy, or
      // another key must all fail verification.
      const tampered = Buffer.from(body);
      tampered[tampered.length - 2] = (tampered[tampered.length - 2] ?? 0) ^ 0x01;
      expect(verifies(tampered, signature, publicKeyPem)).toBe(false);
      expect(verifies(response.body.replace('org-1', 'org-2'), signature, publicKeyPem)).toBe(false);
      expect(verifies(body, signature, generateEd25519KeyPair().publicKeyPem)).toBe(false);
      await app.close();
      db.close();
    });
  }

  it('serves exports unsigned and reports signing as disabled when no key is configured', async () => {
    const { app, db } = await buildApp(undefined);
    const response = await app.inject({ method: 'GET', url: '/api/evidence/export' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ schemaVersion: '1.0', organizationId: 'org-1' });
    expect(response.headers[EXPORT_SIGNATURE_HEADERS.signature]).toBeUndefined();
    const report = await app.inject({ method: 'GET', url: '/api/audit/report' });
    expect(report.headers[EXPORT_SIGNATURE_HEADERS.signature]).toBeUndefined();
    const key = await app.inject({ method: 'GET', url: '/api/evidence/signing-key' });
    expect(key.statusCode).toBe(404);
    expect(key.json()).toEqual({ error: { code: 'EXPORT_SIGNING_DISABLED', message: 'this deployment does not sign compliance exports' } });
    await app.close();
    db.close();
  });
});

describe('retired export verification keys', () => {
  const retiredPair = generateEd25519KeyPair();
  const olderPair = generateEd25519KeyPair();
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'export-retired-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('parses every PEM public key with its key id, ignoring text between blocks', () => {
    const parsed = parseRetiredVerificationKeys(`# rotated 2026-11\n${retiredPair.publicKeyPem}\n# rotated 2026-06\n${olderPair.publicKeyPem}`);
    expect(parsed.map((key) => key.keyId)).toEqual([fingerprintSpki(retiredPair.publicKeyPem), fingerprintSpki(olderPair.publicKeyPem)]);
    expect(parsed[0]).toEqual({ algorithm: 'ed25519', keyId: fingerprintSpki(retiredPair.publicKeyPem), publicKeyPem: retiredPair.publicKeyPem });
  });

  it('refuses a private key, a non-Ed25519 key and a file with no key, without echoing key text', () => {
    const privateBody = retiredPair.privateKeyPem.split('\n')[1] ?? '';
    const failure = (() => {
      try {
        parseRetiredVerificationKeys(`${olderPair.publicKeyPem}${retiredPair.privateKeyPem}`);
      } catch (error) {
        return String(error);
      }
      return '';
    })();
    expect(failure).toMatch(/block 2 is a PRIVATE KEY block; only PUBLIC KEY blocks are allowed/);
    expect(failure).not.toContain(privateBody);
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ format: 'pem', type: 'spki' }).toString();
    expect(() => parseRetiredVerificationKeys(rsa)).toThrow(/block 1 must be an Ed25519 key, not rsa/);
    expect(() => parseRetiredVerificationKeys('nothing here')).toThrow(/no PEM public key/);
  });

  it('serves the current key once even when the retired file also lists it', () => {
    const signer = ExportSigner.fromPrivateKeyPem(keys.privateKeyPem, parseRetiredVerificationKeys(`${keys.publicKeyPem}${retiredPair.publicKeyPem}${retiredPair.publicKeyPem}`));
    expect(signer.retiredVerificationKeys.map((key) => key.keyId)).toEqual([fingerprintSpki(retiredPair.publicKeyPem)]);
  });

  it('loads the retired keys file and names the variable when it is malformed', async () => {
    const keyFile = join(dir, 'current.pem');
    await writeFile(keyFile, keys.privateKeyPem, { mode: 0o600 });
    const retiredFile = join(dir, 'retired.pem');
    await writeFile(retiredFile, retiredPair.publicKeyPem);
    const signer = await loadExportSigner({ privateKeyFile: keyFile, retiredPublicKeysFile: retiredFile });
    expect(signer.retiredVerificationKeys).toEqual([{ algorithm: 'ed25519', keyId: fingerprintSpki(retiredPair.publicKeyPem), publicKeyPem: retiredPair.publicKeyPem }]);
    await expect(loadExportSigner({ privateKeyFile: keyFile, retiredPublicKeysFile: join(dir, 'absent.pem') }))
      .rejects.toThrow(/PROMPTSHEON_EXPORT_SIGNING_RETIRED_KEYS_FILE: cannot read .*absent\.pem \(ENOENT\)/);
    const bad = join(dir, 'bad-retired.pem');
    await writeFile(bad, retiredPair.privateKeyPem);
    const failure = await loadExportSigner({ privateKeyFile: keyFile, retiredPublicKeysFile: bad }).catch((error: unknown) => String(error));
    expect(failure).toMatch(/PROMPTSHEON_EXPORT_SIGNING_RETIRED_KEYS_FILE: .*bad-retired\.pem: block 1 is a PRIVATE KEY block/);
    expect(failure).not.toContain(retiredPair.privateKeyPem.split('\n')[1] ?? '');
  });

  it('is configured from PROMPTSHEON_EXPORT_SIGNING_RETIRED_KEYS_FILE, which requires the signing key', () => {
    const names = ['PROMPTSHEON_EXPORT_SIGNING_KEY_FILE', 'PROMPTSHEON_EXPORT_SIGNING_RETIRED_KEYS_FILE'] as const;
    const previous = names.map((name) => process.env[name]);
    try {
      process.env['PROMPTSHEON_EXPORT_SIGNING_KEY_FILE'] = '/run/secrets/export.pem';
      process.env['PROMPTSHEON_EXPORT_SIGNING_RETIRED_KEYS_FILE'] = '/etc/promptsheon/retired.pem';
      expect(loadConfig().exportSigning).toEqual({ privateKeyFile: '/run/secrets/export.pem', retiredPublicKeysFile: '/etc/promptsheon/retired.pem' });
      delete process.env['PROMPTSHEON_EXPORT_SIGNING_KEY_FILE'];
      expect(() => loadConfig()).toThrow(/PROMPTSHEON_EXPORT_SIGNING_RETIRED_KEYS_FILE requires PROMPTSHEON_EXPORT_SIGNING_KEY_FILE/);
    } finally {
      names.forEach((name, index) => {
        const value = previous[index];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      });
    }
  });

  it('serves every key by key id, so a file signed with a retired key verifies and an unknown key id finds no key', async () => {
    const signer = ExportSigner.fromPrivateKeyPem(keys.privateKeyPem, parseRetiredVerificationKeys(retiredPair.publicKeyPem));
    const { app, db } = await buildApp(signer);
    const served = await app.inject({ method: 'GET', url: '/api/evidence/signing-keys' });
    expect(served.statusCode).toBe(200);
    const listing = served.json() as { currentKeyId: string; keys: Array<ExportVerificationKey & { status: string }> };
    expect(listing.currentKeyId).toBe(fingerprintSpki(keys.publicKeyPem));
    expect(listing.keys.map((key) => [key.keyId, key.status])).toEqual([
      [fingerprintSpki(keys.publicKeyPem), 'current'],
      [fingerprintSpki(retiredPair.publicKeyPem), 'retired'],
    ]);
    expect(served.body).not.toContain('PRIVATE KEY');
    // The original route still serves only the current key.
    expect((await app.inject({ method: 'GET', url: '/api/evidence/signing-key' })).json()).toEqual(signer.verificationKey);

    const body = Buffer.from('{"items":[]}', 'utf8');
    const oldSignature = sign(null, body, retiredPair.privateKeyPem).toString('base64');
    const byKeyId = (keyId: string) => listing.keys.find((key) => key.keyId === keyId);
    const retiredKey = byKeyId(fingerprintSpki(retiredPair.publicKeyPem));
    expect(retiredKey && verifies(body, oldSignature, retiredKey.publicKeyPem)).toBe(true);
    expect(byKeyId(fingerprintSpki(olderPair.publicKeyPem))).toBeUndefined();
    await app.close();
    db.close();
  });
});

describe('paged evidence export', () => {
  it('follows nextCursor through records that share a timestamp, each page signed and chained to the next', async () => {
    const signer = ExportSigner.fromPrivateKeyPem(keys.privateKeyPem);
    const { app, db } = await buildApp(signer);
    const repo = new EvidenceRepo(db);
    // Seven records at one instant: a cursor on the timestamp alone would skip the ones sharing it.
    for (let index = 0; index < 7; index += 1) {
      repo.append({ eventType: 'model.called', occurredAt: '2026-01-01T00:00:00.000Z', organizationId: 'org-1', correlationId: `c-${index}`, payload: { index } });
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const url: string = `/api/evidence/export?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(200);
      expect(verifies(response.rawPayload, String(response.headers[EXPORT_SIGNATURE_HEADERS.signature]), keys.publicKeyPem)).toBe(true);
      const page = response.json() as { cursor: string | null; nextCursor: string | null; items: Array<{ id: string }> };
      expect(page.cursor).toBe(cursor);
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== null && pages < 10);
    // 8 records (one from setup) at 3 per page: 3 pages, the last one short, and no empty trailing page.
    expect(pages).toBe(3);
    expect(seen).toHaveLength(8);
    expect(new Set(seen).size).toBe(8);
    const all = repo.listByOrganization('org-1', { limit: 500 }).map((record) => record.id);
    expect(seen).toEqual(all);

    const list = await app.inject({ method: 'GET', url: '/api/evidence?limit=8' });
    expect(list.json()).toMatchObject({ total: 8, nextCursor: null });
    // A page names the filters it was selected by inside the signed body.
    const filtered = await app.inject({ method: 'GET', url: '/api/evidence/export?limit=3&eventType=model.called' });
    const filteredPage = filtered.json() as { filters: Record<string, string>; nextCursor: string | null };
    expect(filteredPage.filters).toEqual({ eventType: 'model.called' });
    // A trace's export is one unfiltered page, so a cursor or filter it would ignore is refused, not signed as applied.
    const traceWithCursor = await app.inject({ method: 'GET', url: `/api/evidence/export?traceId=t-1&cursor=${encodeURIComponent(String(filteredPage.nextCursor))}` });
    expect(traceWithCursor.statusCode).toBe(422);
    const bad = await app.inject({ method: 'GET', url: '/api/evidence/export?cursor=not-a-cursor' });
    expect(bad.statusCode).toBe(422);
    await app.close();
    db.close();
  });
});

describe('paged audit report', () => {
  it('follows nextCursor through the filtered entries, each page signed, content-hashed and chained to the next', async () => {
    const signer = ExportSigner.fromPrivateKeyPem(keys.privateKeyPem);
    const { app, db } = await buildApp(signer);
    // Audit entries belong to their author's organization, so the author must be a member of org-1.
    db.prepare(`INSERT INTO users (id, org_id, email, name, role, created_at, updated_at) VALUES ('u-auditor','org-1','auditor@e.test','Auditor','admin',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`).run();
    const audit = new AuditChain(db);
    for (let index = 0; index < 6; index += 1) {
      audit.append({ userId: 'u-auditor', action: index % 2 === 0 ? 'release.activate' : 'manifest.save', resource: 'release', details: `{"index":${index}}`, resourceKind: 'release', resourceId: `r-${index}` });
    }
    const seen: string[] = [];
    const heads = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    do {
      const url: string = `/api/audit/report?limit=2&action=release.activate${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(200);
      expect(verifies(response.rawPayload, String(response.headers[EXPORT_SIGNATURE_HEADERS.signature]), keys.publicKeyPem)).toBe(true);
      const page = response.json() as {
        cursor: string | null;
        nextCursor: string | null;
        filters: Record<string, string | number>;
        chainHead: string;
        entryCount: number;
        entries: Array<{ id: string; action: string }>;
        signature: { algorithm: string; value: string };
      };
      // The requested cursor sits inside the signed body, so a reordered or dropped page breaks the chain.
      expect(page.cursor).toBe(cursor);
      expect(page.filters).toEqual({ action: 'release.activate', limit: 2 });
      expect(page.entryCount).toBe(page.entries.length);
      expect(page.entries.every((entry) => entry.action === 'release.activate')).toBe(true);
      const { signature, ...unsigned } = page;
      expect(signature.value).toBe(createHash('sha256').update(JSON.stringify(unsigned)).digest('hex'));
      heads.add(page.chainHead);
      seen.push(...page.entries.map((entry) => entry.id));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== null && pages < 10);
    // Three matching entries at two per page: two pages, the last one short, and no empty trailing page.
    expect(pages).toBe(2);
    expect(seen).toHaveLength(3);
    const expected = audit.entriesForOrganization('org-1').filter((entry) => entry.action === 'release.activate').map((entry) => entry.id);
    expect(seen).toEqual(expected);
    // Every page names the organization's chain head, not the last entry of its own page.
    expect([...heads]).toEqual([audit.entriesForOrganization('org-1').at(-1)?.entryHash]);
    await app.close();
    db.close();
  });
});
