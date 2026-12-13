import type Database from 'better-sqlite3';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { SQL_NOW } from './sql-time.js';

/** Metadata of a stored secret. The plaintext is never part of this record. */
export interface VaultSecret {
  id: string;
  organizationId: string;
  name: string;
  /**
   * Fingerprint of the keyring key that encrypted the secret. A secret
   * stored before this was recorded holds a hash of its value instead.
   */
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

/**
 * Outcome of {@link VaultRepo.rotateActiveKey}: the key retired, the key now
 * active, how many secrets moved and how many organizations they belong to.
 * The keyring is platform-wide, so one rotation spans every organization.
 */
export interface VaultKeyRotation {
  retiredFingerprint: string;
  key: VaultKeyringEntry;
  reencrypted: number;
  organizations: number;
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

/** AES-GCM nonce and authentication tag sizes, in bytes, of every sealed value. */
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

function encrypt(value: string, key: Buffer): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: AUTH_TAG_BYTES });
  const enc = Buffer.concat([cipher.update(value, 'utf-8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

/** {@link decrypt}, or null when `key` did not encrypt `blob` (AES-GCM authenticates the key). */
function tryDecrypt(blob: string, key: Buffer): string | null {
  try {
    return decrypt(blob, key);
  } catch {
    return null;
  }
}

function decrypt(blob: string, key: Buffer): string {
  const buf = Buffer.from(blob, 'base64');
  // Without a pinned tag length, GCM accepts a tag as short as 4 bytes, so a
  // truncated value would authenticate against a far weaker check.
  if (buf.length < IV_BYTES + AUTH_TAG_BYTES) throw new Error('sealed value is too short to carry a nonce and authentication tag');
  const iv = buf.subarray(0, IV_BYTES);
  const tag = buf.subarray(IV_BYTES, IV_BYTES + AUTH_TAG_BYTES);
  const enc = buf.subarray(IV_BYTES + AUTH_TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: AUTH_TAG_BYTES });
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

  /**
   * Store `value` as the organization's secret `name`, encrypted under the
   * active key, whose fingerprint it records so the secret is still read,
   * and re-encrypted, after the key is rotated.
   */
  set(orgId: string, name: string, value: string, createdBy: string): VaultSecret {
    const { fingerprint: fp, key } = this.activeKey();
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

  /**
   * The plaintext of the organization's secret `name`, or null when there is
   * none. A secret whose recorded fingerprint names no key (one stored before
   * the key was recorded) is read with whichever keyring key encrypted it.
   *
   * @throws Error when no key the KMS resolves can decrypt it.
   */
  resolve(orgId: string, name: string): string | null {
    const row = this.db
      .prepare('SELECT ciphertext, fingerprint FROM vault_secrets WHERE organization_id = ? AND name = ?')
      .get(orgId, name) as { ciphertext: string; fingerprint: string } | undefined;
    if (!row) return null;
    const key = this.kms.resolve(row.fingerprint);
    if (key) return decrypt(row.ciphertext, key);
    for (const candidate of this.keyringKeys()) {
      const plain = tryDecrypt(row.ciphertext, candidate);
      if (plain !== null) return plain;
    }
    throw new Error(`no vault key can read the secret ${name}`);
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

  /**
   * Retire the active key for a fresh one labelled `label` and, when
   * `reencrypt` is true, move every secret the retired key encrypted onto the
   * fresh key, all in one immediate transaction. A refused write keeps neither
   * the new key nor any moved secret, so a client that sends the rotation
   * again moves the secrets off the key it meant to retire; were the two
   * committed apart, a retry after a refused re-encrypt would rotate once more
   * and move nothing, leaving the secrets on the retired key for good. Inside a
   * caller's transaction the whole rotation commits or rolls back with it.
   *
   * The keyring is shared by every organization, so the rotation moves the
   * secrets of all of them; the outcome counts the organizations whose
   * secrets moved. Returns null when no key is active.
   *
   * @throws Error when the KMS does not produce a usable key or cannot resolve the retired one.
   */
  rotateActiveKey(label: string, reencrypt: boolean): VaultKeyRotation | null {
    return this.db.transaction((): VaultKeyRotation | null => {
      const retired = this.listKeyring().find((k) => k.active);
      if (!retired) return null;
      const key = this.rotate(retired.fingerprint, label);
      const reencrypted = reencrypt ? this.reencryptAllFromKey(retired.fingerprint, key.fingerprint) : 0;
      // Within this transaction only the re-encrypt can have put a secret on the fresh key.
      const { organizations } = this.db
        .prepare('SELECT COUNT(DISTINCT organization_id) AS organizations FROM vault_secrets WHERE fingerprint = ?')
        .get(key.fingerprint) as { organizations: number };
      return { retiredFingerprint: retired.fingerprint, key, reencrypted, organizations };
    }).immediate();
  }

  /**
   * Re-encrypt every stored secret the key `fromFingerprint` encrypted under
   * the key `toFingerprint`, recording it; returns how many. A secret whose
   * recorded fingerprint names no key (one stored before the key was
   * recorded) moves too when `fromFingerprint`'s key decrypts it.
   *
   * The secrets are read and rewritten in one immediate transaction, which
   * holds the write lock from the read on: a secret another connection or
   * process sets meanwhile is either written before the read, and moved, or
   * waits for the rewrite, and is never overwritten with the value it replaced.
   *
   * @throws Error when the KMS cannot resolve either key.
   */
  reencryptAllFromKey(fromFingerprint: string, toFingerprint: string): number {
    const fromKey = this.kms.resolve(fromFingerprint);
    const toKey = this.kms.resolve(toFingerprint);
    if (!fromKey || !toKey) throw new Error('KMS cannot resolve one of the fingerprints');
    return this.db.transaction(() => {
      const rows = this.db
        .prepare('SELECT id, ciphertext, fingerprint FROM vault_secrets')
        .all() as Array<{ id: string; ciphertext: string; fingerprint: string }>;
      const rewrite = this.db.prepare(`UPDATE vault_secrets SET ciphertext = ?, fingerprint = ?, rotated_at = ${SQL_NOW} WHERE id = ?`);
      let moved = 0;
      for (const r of rows) {
        const plain = r.fingerprint === fromFingerprint
          ? decrypt(r.ciphertext, fromKey)
          : this.kms.resolve(r.fingerprint) === null ? tryDecrypt(r.ciphertext, fromKey) : null;
        if (plain === null) continue;
        rewrite.run(encrypt(plain, toKey), toFingerprint, r.id);
        moved++;
      }
      return moved;
    }).immediate();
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

  /** Every keyring key the KMS resolves, the active one first. */
  private keyringKeys(): Buffer[] {
    const rows = this.db
      .prepare('SELECT fingerprint FROM vault_keyring ORDER BY active DESC, created_at DESC')
      .all() as Array<{ fingerprint: string }>;
    return rows.flatMap((row) => this.kms.resolve(row.fingerprint) ?? []);
  }

  private requireKeyByFingerprint(fp: string): Buffer {
    const buf = this.kms.resolve(fp);
    if (buf) return buf;
    // KMS doesn't have it. Fall back to active key (best-effort).
    return this.requireActiveKey();
  }
}
