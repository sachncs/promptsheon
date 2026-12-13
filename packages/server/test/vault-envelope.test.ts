import Database from 'better-sqlite3';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { previousVaultMasterKeysFromEnv, vaultMasterKeyFromEnv } from '../src/config/env.js';
import { LocalKms, VaultRepo } from '../src/repos/vault.js';
import { VaultMasterKey, VaultMasterKeyMismatchError } from '../src/security/vault-master-key.js';
import { buildDbAtVersion, migrateToLatest, seedTenant } from './tenancy-fixtures.js';

/** The fingerprint and bytes of the development key migration 037 seeded; both are in the source. */
const DEV_FINGERPRINT = 'dev-key-2026';
const DEV_KEY = createHash('sha256').update('promptsheon-dev-vault-key').digest();
/** The last migration before keyring keys were wrapped. */
const BEFORE_WRAPPING = 129;

const masterKey = (): VaultMasterKey => VaultMasterKey.parse(randomBytes(32).toString('base64'), 'TEST_MASTER_KEY');

/** Encrypts as the vault always has: base64 of nonce, tag and ciphertext under AES-256-GCM. */
function legacyEncrypt(value: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  const encrypted = Buffer.concat([cipher.update(value, 'utf-8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

/** Every encoding of `key` a careless store might have written. */
function encodingsOf(key: Buffer): Buffer[] {
  return [key, Buffer.from(key.toString('base64')), Buffer.from(key.toString('hex'))];
}

describe('vault envelope encryption', () => {
  const opened: Database.Database[] = [];
  const open = (db: Database.Database): Database.Database => {
    opened.push(db);
    return db;
  };
  afterEach(() => {
    for (const db of opened.splice(0)) if (db.open) db.close();
    vi.unstubAllEnvs();
  });

  it('never writes a data key to the database file, in any encoding', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vault-envelope-'));
    try {
      const path = join(dir, 'vault.db');
      const db = open(new Database(path));
      migrateToLatest(db);
      const tenant = seedTenant(db, 'one');
      const kms = new LocalKms(db, masterKey());
      const vault = new VaultRepo(db, kms);
      vault.secureKeyring();
      vault.set(tenant.orgId, 'provider/key', 'first', tenant.userId);
      vault.rotateActiveKey('quarterly', true);
      vault.set(tenant.orgId, 'provider/other', 'second', tenant.userId);

      const keys = vault.listKeyring().map((entry) => kms.resolve(entry.fingerprint));
      expect(keys).toHaveLength(2);
      for (const entry of vault.listKeyring()) expect(VaultMasterKey.isWrapped(entry.ciphertext ?? '')).toBe(true);
      db.close();

      const file = readFileSync(path);
      for (const key of keys) {
        if (!key) throw new Error('a keyring key did not resolve');
        for (const encoding of encodingsOf(key)) expect(file.includes(encoding)).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses, in the database itself, a keyring key that is not wrapped', () => {
    const db = open(new Database(':memory:'));
    migrateToLatest(db);
    const insert = () => db.prepare("INSERT INTO vault_keyring (label, fingerprint, ciphertext, active) VALUES ('raw', 'fp-raw', ?, 0)")
      .run(randomBytes(32).toString('base64'));
    expect(insert).toThrow(/must be stored wrapped/);
  });

  it('gives a fresh install an active key that is neither the development key nor derivable from the source', () => {
    const db = open(new Database(':memory:'));
    migrateToLatest(db);
    const tenant = seedTenant(db, 'one');
    const kms = new LocalKms(db, masterKey());
    const vault = new VaultRepo(db, kms);

    const secured = vault.secureKeyring();

    const active = vault.listKeyring().filter((entry) => entry.active);
    expect(active).toHaveLength(1);
    expect(secured.activeFingerprint).toBe(active[0]?.fingerprint);
    expect(active[0]?.fingerprint).not.toBe(DEV_FINGERPRINT);
    expect(kms.resolve(secured.activeFingerprint)?.equals(DEV_KEY)).toBe(false);
    expect(vault.listKeyring().map((entry) => entry.fingerprint)).not.toContain(DEV_FINGERPRINT);
    expect(kms.resolve(DEV_FINGERPRINT)).toBeNull();
    expect(vault.seal('value').startsWith(`${DEV_FINGERPRINT}:`)).toBe(false);
    expect(vault.set(tenant.orgId, 'provider/key', 'value', tenant.userId).fingerprint).toBe(secured.activeFingerprint);
  });

  it('never seals with the development key even before startup secures the keyring', () => {
    const db = open(new Database(':memory:'));
    migrateToLatest(db);
    const vault = new VaultRepo(db, new LocalKms(db, masterKey()));

    const sealed = vault.seal('value');

    expect(sealed.startsWith(`${DEV_FINGERPRINT}:`)).toBe(false);
    expect(vault.unseal(sealed)).toBe('value');
  });

  describe('an install from before wrapping', () => {
    /** A key generated by a rotation before wrapping existed, stored as plain base64. */
    const plainKey = randomBytes(32);
    const plainFingerprint = createHash('sha256').update(plainKey).digest('hex').slice(0, 32);
    const devSealed = (value: string): string => `${DEV_FINGERPRINT}:${legacyEncrypt(value, DEV_KEY)}`;

    /** A database at migration 129 seeded as 037 left it, plus what an install then stored, migrated to the latest schema. */
    function legacyDatabase(): { db: Database.Database; orgId: string; userId: string } {
      const db = open(buildDbAtVersion(BEFORE_WRAPPING));
      const tenant = seedTenant(db, 'legacy');
      db.prepare("INSERT INTO vault_keyring (label, fingerprint, ciphertext, active) VALUES ('retired', ?, ?, 0)")
        .run(plainFingerprint, plainKey.toString('base64'));
      const secret = db.prepare("INSERT INTO vault_secrets (id, organization_id, name, ciphertext, fingerprint, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, '2026-01-01')");
      secret.run('s-dev', tenant.orgId, 'provider/anthropic', legacyEncrypt('dev-sealed-secret', DEV_KEY), DEV_FINGERPRINT, tenant.userId);
      secret.run('s-plain', tenant.orgId, 'provider/openai', legacyEncrypt('plain-key-secret', plainKey), plainFingerprint, tenant.userId);
      // A secret from before fingerprints named keys: it records a hash of its value instead.
      secret.run('s-hash', tenant.orgId, 'oidc/client', legacyEncrypt('hash-fingerprint-secret', DEV_KEY), 'a'.repeat(64), tenant.userId);
      migrateToLatest(db);
      db.prepare(`
        INSERT INTO execution_jobs (id, organization_id, kind, model_task_json, input_hash, input_json, idempotency_key, state, attempts, max_attempts, available_at, created_at)
        VALUES ('job-1', ?, 'model-task', ?, ?, ?, 'job-1', 'queued', 0, 3, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
      `).run(tenant.orgId, JSON.stringify({ task: 'playground-complete' }), 'h'.repeat(64), JSON.stringify({
        actorId: tenant.userId,
        target: { model: 'm', provider: 'custom', baseUrl: 'https://llm.example.test/v1', sealedApiKey: devSealed('caller-api-key'), sealedBaseUrl: devSealed('https://llm.example.test/v1?key=q') },
        prompt: 'p',
        temperature: 0,
      }));
      db.prepare("INSERT INTO execution_checkpoints (execution_id, step_id, state, output, metadata, created_at) VALUES ('job-1', 'n1', 'completed', 'out', ?, '2026-01-01')")
        .run(JSON.stringify({ toolCalls: devSealed('[{"name":"search"}]'), other: 1 }));
      return { db, orgId: tenant.orgId, userId: tenant.userId };
    }

    it('wraps every plain key and moves everything the development key encrypted onto a fresh wrapped key, reading the same values', () => {
      const { db, orgId } = legacyDatabase();
      const key = masterKey();
      const kms = new LocalKms(db, key);
      const vault = new VaultRepo(db, kms);

      const secured = vault.secureKeyring();

      expect(secured).toMatchObject({ verifiedKeys: 0, wrappedKeys: 1, retiredDevelopmentKey: true, reencryptedSecrets: 2, resealedValues: 3 });
      const keyring = vault.listKeyring();
      expect(keyring.map((entry) => entry.fingerprint)).not.toContain(DEV_FINGERPRINT);
      expect(keyring.filter((entry) => entry.active).map((entry) => entry.fingerprint)).toEqual([secured.activeFingerprint]);
      expect(secured.activeFingerprint).not.toBe(plainFingerprint);
      for (const entry of keyring) expect(VaultMasterKey.isWrapped(entry.ciphertext ?? '')).toBe(true);
      expect(JSON.stringify(db.prepare('SELECT * FROM vault_keyring').all())).not.toContain(plainKey.toString('base64'));

      // A new process with the same master key reads every value back unchanged.
      const reopened = new VaultRepo(db, new LocalKms(db, key));
      expect(reopened.resolve(orgId, 'provider/anthropic')).toBe('dev-sealed-secret');
      expect(reopened.resolve(orgId, 'provider/openai')).toBe('plain-key-secret');
      expect(reopened.resolve(orgId, 'oidc/client')).toBe('hash-fingerprint-secret');
      const fingerprints = Object.fromEntries(reopened.list(orgId).map((secret) => [secret.name, secret.fingerprint]));
      expect(fingerprints).toEqual({ 'oidc/client': secured.activeFingerprint, 'provider/anthropic': secured.activeFingerprint, 'provider/openai': plainFingerprint });

      const input = JSON.parse((db.prepare("SELECT input_json FROM execution_jobs WHERE id = 'job-1'").get() as { input_json: string }).input_json) as { target: { sealedApiKey: string; sealedBaseUrl: string } };
      expect(input.target.sealedApiKey.startsWith(`${secured.activeFingerprint}:`)).toBe(true);
      expect(reopened.unseal(input.target.sealedApiKey)).toBe('caller-api-key');
      expect(reopened.unseal(input.target.sealedBaseUrl)).toBe('https://llm.example.test/v1?key=q');
      const metadata = JSON.parse((db.prepare("SELECT metadata FROM execution_checkpoints WHERE execution_id = 'job-1'").get() as { metadata: string }).metadata) as { toolCalls: string; other: number };
      expect(metadata.other).toBe(1);
      expect(reopened.unseal(metadata.toolCalls)).toBe('[{"name":"search"}]');
      expect(JSON.stringify(db.prepare('SELECT input_json, metadata FROM execution_jobs JOIN execution_checkpoints ON execution_id = id').all())).not.toContain(`${DEV_FINGERPRINT}:`);
    });

    it('changes nothing when startup runs again', () => {
      const { db, orgId } = legacyDatabase();
      const vault = new VaultRepo(db, new LocalKms(db, masterKey()));
      const first = vault.secureKeyring();
      const keyring = vault.listKeyring();

      expect(vault.secureKeyring()).toEqual({ verifiedKeys: 2, wrappedKeys: 0, rewrappedKeys: 0, retiredDevelopmentKey: false, reencryptedSecrets: 0, resealedValues: 0, activeFingerprint: first.activeFingerprint });
      expect(vault.listKeyring()).toEqual(keyring);
      expect(vault.resolve(orgId, 'provider/anthropic')).toBe('dev-sealed-secret');
    });

    it('leaves the install exactly as it was when a development-key value cannot be read', () => {
      const { db } = legacyDatabase();
      db.prepare("UPDATE vault_secrets SET ciphertext = ? WHERE id = 's-dev'").run(legacyEncrypt('x', randomBytes(32)));
      const before = db.prepare('SELECT * FROM vault_keyring ORDER BY id').all();
      const vault = new VaultRepo(db, new LocalKms(db, masterKey()));

      expect(() => vault.secureKeyring()).toThrow();
      expect(db.prepare('SELECT * FROM vault_keyring ORDER BY id').all()).toEqual(before);
    });
  });

  describe('a master key that does not match', () => {
    function securedWith(key: VaultMasterKey): { db: Database.Database; orgId: string } {
      const db = open(new Database(':memory:'));
      migrateToLatest(db);
      const tenant = seedTenant(db, 'one');
      const vault = new VaultRepo(db, new LocalKms(db, key));
      vault.secureKeyring();
      vault.set(tenant.orgId, 'provider/key', 'secret-value', tenant.userId);
      return { db, orgId: tenant.orgId };
    }

    it('fails a read loudly, saying the master key does not match', () => {
      const { db, orgId } = securedWith(masterKey());
      const wrong = new VaultRepo(db, new LocalKms(db, masterKey()));

      expect(() => wrong.resolve(orgId, 'provider/key')).toThrow(VaultMasterKeyMismatchError);
      expect(() => wrong.resolve(orgId, 'provider/key')).toThrow(/master key does not match/);
      expect(() => wrong.seal('value')).toThrow(VaultMasterKeyMismatchError);
    });

    it('stops startup before anything is written', () => {
      const { db } = securedWith(masterKey());
      const before = db.prepare('SELECT * FROM vault_keyring ORDER BY id').all();
      const wrong = new VaultRepo(db, new LocalKms(db, masterKey()));

      expect(() => wrong.secureKeyring()).toThrow(/master key does not match/);
      expect(db.prepare('SELECT * FROM vault_keyring ORDER BY id').all()).toEqual(before);
    });

    it('re-wraps every key under a new master key when the old one is given as previous, reading the same values', () => {
      const [oldKey, newKey] = [masterKey(), masterKey()];
      const { db, orgId } = securedWith(oldKey);
      const rotated = new VaultRepo(db, new LocalKms(db, newKey, [oldKey]));

      expect(rotated.secureKeyring()).toMatchObject({ rewrappedKeys: 1, verifiedKeys: 0 });
      expect(rotated.resolve(orgId, 'provider/key')).toBe('secret-value');
      // Afterwards the new master key alone opens everything, and the old one opens nothing.
      expect(new VaultRepo(db, new LocalKms(db, newKey)).secureKeyring()).toMatchObject({ rewrappedKeys: 0, verifiedKeys: 1 });
      expect(() => new VaultRepo(db, new LocalKms(db, oldKey)).resolve(orgId, 'provider/key')).toThrow(VaultMasterKeyMismatchError);
    });

    it('still stops startup when a key opens under neither the master key nor a previous one', () => {
      const { db } = securedWith(masterKey());
      const before = db.prepare('SELECT * FROM vault_keyring ORDER BY id').all();

      expect(() => new VaultRepo(db, new LocalKms(db, masterKey(), [masterKey()])).secureKeyring()).toThrow(/master key does not match/);
      expect(db.prepare('SELECT * FROM vault_keyring ORDER BY id').all()).toEqual(before);
    });

    it('does not open a wrapped key moved to another fingerprint, even under the right master key', () => {
      const key = masterKey();
      const { db } = securedWith(key);
      const [first, second] = [randomBytes(32), randomBytes(32)];
      const insert = db.prepare("INSERT INTO vault_keyring (label, fingerprint, ciphertext, active) VALUES ('k', ?, ?, 0)");
      // Each wrapped value is bound to its fingerprint as associated data, so swapping two rows' values opens neither.
      insert.run('fp-first', key.wrap('fp-second', second));
      insert.run('fp-second', key.wrap('fp-first', first));
      const kms = new LocalKms(db, key);

      expect(() => kms.resolve('fp-first')).toThrow(VaultMasterKeyMismatchError);
      expect(() => kms.resolve('fp-second')).toThrow(VaultMasterKeyMismatchError);
    });
  });

  describe('rotation', () => {
    it('makes a fresh wrapped key active and keeps reading what the retired key encrypted and sealed', () => {
      const db = open(new Database(':memory:'));
      migrateToLatest(db);
      const tenant = seedTenant(db, 'one');
      const key = masterKey();
      const vault = new VaultRepo(db, new LocalKms(db, key));
      const { activeFingerprint: retired } = vault.secureKeyring();
      vault.set(tenant.orgId, 'provider/key', 'kept', tenant.userId);
      const sealed = vault.seal('sealed-before');

      const rotation = vault.rotateActiveKey('quarterly', true);

      expect(rotation).toMatchObject({ retiredFingerprint: retired, reencrypted: 1, organizations: 1 });
      expect(VaultMasterKey.isWrapped(rotation?.key.ciphertext ?? '')).toBe(true);
      const reopened = new VaultRepo(db, new LocalKms(db, key));
      expect(reopened.list(tenant.orgId).map((secret) => secret.fingerprint)).toEqual([rotation?.key.fingerprint]);
      expect(reopened.resolve(tenant.orgId, 'provider/key')).toBe('kept');
      expect(reopened.unseal(sealed)).toBe('sealed-before');
      expect(reopened.seal('after').startsWith(`${rotation?.key.fingerprint}:`)).toBe(true);
    });
  });

  describe('PROMPTSHEON_VAULT_MASTER_KEY', () => {
    const KEY = randomBytes(32);

    it('is required in production', () => {
      vi.stubEnv('PROMPTSHEON_VAULT_MASTER_KEY', '');
      expect(() => vaultMasterKeyFromEnv('production')).toThrow(/PROMPTSHEON_VAULT_MASTER_KEY is required in production/);
    });

    it('may not be the development key in production', () => {
      vi.stubEnv('PROMPTSHEON_VAULT_MASTER_KEY', createHash('sha256').update('promptsheon-development-vault-master-key').digest('hex'));
      expect(() => vaultMasterKeyFromEnv('production')).toThrow(/must not be the development key/);
    });

    it('falls back to the development key outside production', () => {
      vi.stubEnv('PROMPTSHEON_VAULT_MASTER_KEY', '');
      for (const nodeEnv of ['development', 'test']) {
        const key = vaultMasterKeyFromEnv(nodeEnv);
        expect(key.origin).toBe('development');
        expect(key.isDevelopmentKey()).toBe(true);
      }
    });

    it('accepts 32 bytes as hex or base64', () => {
      for (const encoded of [KEY.toString('hex'), KEY.toString('base64'), KEY.toString('base64').replace(/=$/, '')]) {
        vi.stubEnv('PROMPTSHEON_VAULT_MASTER_KEY', encoded);
        const key = vaultMasterKeyFromEnv('production');
        expect(key.origin).toBe('configured');
        expect(key.unwrap('fp', VaultMasterKey.parse(KEY.toString('hex'), 'X').wrap('fp', KEY)).equals(KEY)).toBe(true);
      }
    });

    it('takes a previous master key, or the word development, to rotate away from; production accepts the development key only when named', () => {
      vi.stubEnv('PROMPTSHEON_VAULT_PREVIOUS_MASTER_KEY', '');
      expect(previousVaultMasterKeysFromEnv('production')).toEqual([]);
      expect(previousVaultMasterKeysFromEnv('development').map((key) => key.isDevelopmentKey())).toEqual([true]);
      vi.stubEnv('PROMPTSHEON_VAULT_PREVIOUS_MASTER_KEY', 'development');
      expect(previousVaultMasterKeysFromEnv('production').map((key) => key.isDevelopmentKey())).toEqual([true]);
      vi.stubEnv('PROMPTSHEON_VAULT_PREVIOUS_MASTER_KEY', KEY.toString('hex'));
      expect(previousVaultMasterKeysFromEnv('production').map((key) => key.origin)).toEqual(['configured']);
      vi.stubEnv('PROMPTSHEON_VAULT_PREVIOUS_MASTER_KEY', 'short');
      expect(() => previousVaultMasterKeysFromEnv('production')).toThrow(/PROMPTSHEON_VAULT_PREVIOUS_MASTER_KEY must be 32 bytes/);
    });

    it('rejects anything but 32 bytes, without echoing the value', () => {
      for (const malformed of ['short', randomBytes(16).toString('hex'), randomBytes(31).toString('base64'), randomBytes(33).toString('base64'), `${KEY.toString('hex')}00`]) {
        vi.stubEnv('PROMPTSHEON_VAULT_MASTER_KEY', malformed);
        expect(() => vaultMasterKeyFromEnv('development')).toThrow('PROMPTSHEON_VAULT_MASTER_KEY must be 32 bytes, encoded as 64 hex digits or as base64');
      }
    });
  });
});
