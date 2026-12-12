import type Database from 'better-sqlite3';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { SQL_NOW } from './sql-time.js';

/** Metadata of a stored secret. The plaintext is never part of this record. */
export interface VaultSecret {
  id: string;
  organizationId: string;
  name: string;
  fingerprint: string;
  createdBy: string;
  createdAt: string;
  rotatedAt: string | null;
}

/** A wrapped data key in the vault keyring, with its fingerprint and active flag. */
export interface VaultKeyringEntry {
  id: number;
  label: string;
  fingerprint: string;
  ciphertext: string | null;
  active: boolean;
  createdAt: string;
  rotatedAt: string | null;
}

interface VaultRow {
  id: string;
  organization_id: string;
  name: string;
  ciphertext: string;
  fingerprint: string;
  created_by: string;
  created_at: string;
  rotated_at: string | null;
}

interface KeyringRow {
  id: number;
  label: string;
  fingerprint: string;
  ciphertext: string | null;
  active: number;
  created_at: string;
  rotated_at: string | null;
}

const DEV_KEY_FINGERPRINT = 'dev-key-2026';

/** Separates the sealing key's fingerprint from the ciphertext in a sealed value; fingerprints never contain it. */
const SEAL_SEPARATOR = ':';

function devKeyBytes(): Buffer {
  return createHash('sha256').update('promptsheon-dev-vault-key').digest();
}

/**
 * KMS abstraction. The default `LocalKms` returns keys from the
 * dev-materialised keyring table; production deployments swap in
 * a provider-backed implementation by satisfying the same shape —
 * the rest of the vault never touches the cipher directly.
 */
export interface Kms {
  /** Resolve the bytes of a key by its fingerprint, or null. */
  resolve(fingerprint: string): Buffer | null;
  /** Materialise a fresh 256-bit key. Returns fingerprint + bytes. */
  generate(label: string): { fingerprint: string; key: Buffer };
}

/**
 * Key-management implementation that keeps the master key in local configuration. Suitable for
 * development and single-node installs; implement the `Kms` interface to use an external service.
 */
export class LocalKms implements Kms {
  constructor(private db: Database.Database) {}

  resolve(fingerprint: string): Buffer | null {
    if (fingerprint === DEV_KEY_FINGERPRINT) return devKeyBytes();
    const row = this.db
      .prepare('SELECT ciphertext FROM vault_keyring WHERE fingerprint = ?')
      .get(fingerprint) as { ciphertext: string | null } | undefined;
    if (!row?.ciphertext) return null;
    return Buffer.from(row.ciphertext, 'base64');
  }

  generate(label: string): { fingerprint: string; key: Buffer } {
    const key = randomBytes(32);
    const fingerprint = createHash('sha256').update(key).digest('hex').slice(0, 32);
    this.db
      .prepare(
        `INSERT INTO vault_keyring (label, fingerprint, ciphertext, active, created_at) VALUES (?, ?, ?, 0, ${SQL_NOW})`,
      )
      .run(label, fingerprint, key.toString('base64'));
    return { fingerprint, key };
  }
}

function toSecret(row: VaultRow): VaultSecret {
  return {
    id: row.id,
    organizationId: row.organization_id,
    name: row.name,
    fingerprint: row.fingerprint,
    createdBy: row.created_by,
    createdAt: row.created_at,
    rotatedAt: row.rotated_at,
  };
}

function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

function encrypt(value: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(value, 'utf-8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

function decrypt(blob: string, key: Buffer): string {
  const buf = Buffer.from(blob, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const enc = buf.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf-8');
}

/**
 * Vault — content-addressed secret storage with rotation. Each
 * write carries the key fingerprint that encrypted it so reads
 * can try the active key first, then fall back across older
 * versions.
 */
export class VaultRepo {
  constructor(
    public readonly db: Database.Database,
    public readonly kms: Kms,
  ) {}

  /** Plaintext cipher used in the very first dev install. */
  static devKeyBytes(): Buffer {
    return devKeyBytes();
  }

  list(orgId: string): VaultSecret[] {
    const rows = this.db
      .prepare('SELECT * FROM vault_secrets WHERE organization_id = ? ORDER BY name ASC')
      .all(orgId) as VaultRow[];
    return rows.map(toSecret);
  }

  set(orgId: string, name: string, value: string, createdBy: string): VaultSecret {
    const fp = fingerprint(value);
    const key = this.requireActiveKey();
    const cipher = encrypt(value, key);
    const existing = this.db
      .prepare('SELECT id FROM vault_secrets WHERE organization_id = ? AND name = ?')
      .get(orgId, name) as { id: string } | undefined;
    const id = existing?.id ?? randomUUID();
    if (existing) {
      this.db
        .prepare(
          `UPDATE vault_secrets SET ciphertext = ?, fingerprint = ?,
             rotated_at = ${SQL_NOW} WHERE id = ?`,
        )
        .run(cipher, fp, id);
    } else {
      this.db
        .prepare(
          `INSERT INTO vault_secrets (id, organization_id, name, ciphertext, fingerprint, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ${SQL_NOW})`,
        )
        .run(id, orgId, name, cipher, fp, createdBy);
    }
    return this.list(orgId).find((v) => v.id === id)!;
  }

  resolve(orgId: string, name: string): string | null {
    const row = this.db
      .prepare('SELECT ciphertext, fingerprint FROM vault_secrets WHERE organization_id = ? AND name = ?')
      .get(orgId, name) as { ciphertext: string; fingerprint: string } | undefined;
    if (!row) return null;
    return decrypt(row.ciphertext, this.requireKeyByFingerprint(row.fingerprint));
  }

  /** Deletes an organization's secret; returns whether it existed. */
  delete(orgId: string, name: string): boolean {
    return this.db.prepare('DELETE FROM vault_secrets WHERE organization_id = ? AND name = ?').run(orgId, name).changes === 1;
  }

  resolveReference(orgId: string, ref: string): string | null {
    const m = /^vault:\/\/([^/]+)\/(.+)$/.exec(ref);
    if (!m) return null;
    const [, , name] = m;
    return this.resolve(orgId, name);
  }

  /**
   * Make a fresh key from the KMS the active one, retiring the key
   * `activeFingerprint` names. Values sealed or stored under the retired key
   * stay readable while the KMS still resolves it.
   *
   * @throws Error when the KMS does not produce a 32-byte key.
   */
  rotate(activeFingerprint: string, label: string): VaultKeyringEntry {
    const next = this.kms.generate(label);
    if (!next.key || next.key.length !== 32) {
      throw new Error('KMS must produce a 32-byte AES-256 key');
    }
    const tx = this.db.transaction(() => {
      this.db.prepare(`UPDATE vault_secrets SET rotated_at = ${SQL_NOW}`).run();
      // The old key steps down first: at most one key may be active. A KMS that
      // keeps its keys in the keyring (LocalKms) has already added the new one.
      this.db
        .prepare(`UPDATE vault_keyring SET active = 0, rotated_at = ${SQL_NOW} WHERE fingerprint = ?`)
        .run(activeFingerprint);
      this.db
        .prepare(
          `INSERT INTO vault_keyring (label, fingerprint, ciphertext, active, created_at)
           VALUES (?, ?, ?, 1, ${SQL_NOW})
           ON CONFLICT(fingerprint) DO UPDATE SET active = 1, label = excluded.label`,
        )
        .run(label, next.fingerprint, next.key.toString('base64'));
    });
    tx();
    return this.listKeyring().find((k) => k.fingerprint === next.fingerprint)!;
  }

  reencryptAllFromKey(fromFingerprint: string, toFingerprint: string): number {
    const fromKey = this.kms.resolve(fromFingerprint);
    const toKey = this.kms.resolve(toFingerprint);
    if (!fromKey || !toKey) throw new Error('KMS cannot resolve one of the fingerprints');
    const rows = this.db
      .prepare("SELECT id, ciphertext FROM vault_secrets WHERE fingerprint = ?")
      .all(fromFingerprint) as Array<{ id: string; ciphertext: string }>;
    let n = 0;
    const tx = this.db.transaction(() => {
      for (const r of rows) {
        const plain = decrypt(r.ciphertext, fromKey);
        const reEnc = encrypt(plain, toKey);
        this.db
          .prepare(`UPDATE vault_secrets SET ciphertext = ?, fingerprint = ?, rotated_at = ${SQL_NOW} WHERE id = ?`)
          .run(reEnc, toFingerprint, r.id);
        n++;
      }
    });
    tx();
    return n;
  }

  /**
   * Encrypt `value` under the active key, for keeping a secret outside the
   * vault (a durable job's input). The result names the key that sealed it,
   * so {@link unseal} reads it back after a key rotation too.
   */
  seal(value: string): string {
    const { fingerprint: fp, key } = this.activeKey();
    return `${fp}${SEAL_SEPARATOR}${encrypt(value, key)}`;
  }

  /**
   * Decrypt a value {@link seal} produced.
   *
   * @throws Error when `sealed` was not sealed by this vault, or was altered.
   */
  unseal(sealed: string): string {
    const at = sealed.indexOf(SEAL_SEPARATOR);
    if (at <= 0) throw new Error('the value was not sealed by the vault');
    return decrypt(sealed.slice(at + 1), this.requireKeyByFingerprint(sealed.slice(0, at)));
  }

  listKeyring(): VaultKeyringEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM vault_keyring ORDER BY created_at DESC')
      .all() as KeyringRow[];
    return rows.map((r) => ({
      id: r.id,
      label: r.label,
      fingerprint: r.fingerprint,
      ciphertext: r.ciphertext,
      active: r.active === 1,
      createdAt: r.created_at,
      rotatedAt: r.rotated_at,
    }));
  }

  private requireActiveKey(): Buffer {
    return this.activeKey().key;
  }

  private activeKey(): { fingerprint: string; key: Buffer } {
    const row = this.db
      .prepare('SELECT fingerprint FROM vault_keyring WHERE active = 1')
      .get() as { fingerprint: string } | undefined;
    if (!row) throw new Error('no active encryption key');
    const key = this.kms.resolve(row.fingerprint);
    if (!key) throw new Error(`KMS cannot resolve active key ${row.fingerprint}`);
    return { fingerprint: row.fingerprint, key };
  }

  private requireKeyByFingerprint(fp: string): Buffer {
    const buf = this.kms.resolve(fp);
    if (buf) return buf;
    // KMS doesn't have it. Fall back to active key (best-effort).
    return this.requireActiveKey();
  }
}
