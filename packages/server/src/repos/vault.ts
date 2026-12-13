import type Database from 'better-sqlite3';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { REVIEW_TOOL_CALLS_KEY } from '../application/execution-ports.js';
import { VaultMasterKey, VaultMasterKeyMismatchError } from '../security/vault-master-key.js';
import { MODEL_TASK_SEALED_PATHS } from './execution-job.js';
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

/**
 * A data key in the vault keyring, with its fingerprint and active flag.
 * `ciphertext` is the key wrapped under the vault master key (null when the
 * KMS keeps the key itself); it is never the key, and never leaves the server.
 */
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

/**
 * Outcome of {@link VaultRepo.secureKeyring}: how many stored keys opened
 * under the master key, how many legacy plain keys were wrapped, whether the
 * public development key was retired and how many secrets and sealed values
 * it still encrypted were moved onto the active key.
 */
export interface VaultKeyringSecuring {
  verifiedKeys: number;
  wrappedKeys: number;
  /** Keys that opened only under a previous master key and were re-wrapped under the current one. */
  rewrappedKeys: number;
  retiredDevelopmentKey: boolean;
  reencryptedSecrets: number;
  resealedValues: number;
  activeFingerprint: string;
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

/**
 * Fingerprint of the development key migration 037 seeded. Its bytes are
 * derived from a string in the source, so nothing it encrypted is secret:
 * migration 130 retires it and {@link VaultRepo.secureKeyring} moves what it
 * encrypted onto a wrapped key, after which no KMS resolves it.
 */
const DEV_KEY_FINGERPRINT = 'dev-key-2026';

/** Separates the sealing key's fingerprint from the ciphertext in a sealed value; fingerprints never contain it. */
const SEAL_SEPARATOR = ':';

/** Label of a key the vault makes when there is no active key to use. */
const FIRST_KEY_LABEL = 'primary';

/** Bytes of an AES-256 data key. */
const KEY_BYTES = 32;

/** The development key's bytes, read only to move what it encrypted off it; see {@link DEV_KEY_FINGERPRINT}. */
function devKeyBytes(): Buffer {
  return createHash('sha256').update('promptsheon-dev-vault-key').digest();
}

/**
 * KMS abstraction. The default `LocalKms` keeps data keys in the keyring
 * table wrapped under a configured master key; a provider-backed KMS can
 * satisfy the same shape — the rest of the vault never touches key storage.
 */
export interface Kms {
  /**
   * Resolve the bytes of a key by its fingerprint, or null when the KMS has no such key.
   *
   * @throws Error when the key exists but cannot be opened (a wrong master key)
   */
  resolve(fingerprint: string): Buffer | null;
  /** Materialise and store a fresh 256-bit key. Returns fingerprint + bytes. */
  generate(label: string): { fingerprint: string; key: Buffer };
  /**
   * Checks every stored key opens, then protects any key stored before it was
   * protected; returns how many keys it checked and how many it protected. A
   * KMS that stores no keys in the keyring has nothing to do.
   *
   * @throws Error when a stored key does not open (a wrong master key)
   */
  secureStoredKeys(): { verified: number; wrapped: number; rewrapped: number };
}

/**
 * Key-management implementation that keeps data keys in the vault keyring,
 * each wrapped under a master key that lives only in configuration
 * (`PROMPTSHEON_VAULT_MASTER_KEY`), so the database alone opens no secret.
 * Without a master key it uses {@link VaultMasterKey.development}, which
 * protects nothing and which production refuses.
 */
export class LocalKms implements Kms {
  /**
   * @param previousMasterKeys master keys a stored key may still be wrapped under after the
   *   master key is rotated; {@link secureStoredKeys} re-wraps such keys under `masterKey`.
   */
  constructor(
    private readonly db: Database.Database,
    private readonly masterKey: VaultMasterKey = VaultMasterKey.development(),
    private readonly previousMasterKeys: readonly VaultMasterKey[] = [],
  ) {}

  /** @throws VaultMasterKeyMismatchError when the key is stored but does not open under the master key */
  resolve(fingerprint: string): Buffer | null {
    const row = this.db
      .prepare('SELECT ciphertext FROM vault_keyring WHERE fingerprint = ?')
      .get(fingerprint) as { ciphertext: string | null } | undefined;
    if (!row?.ciphertext) return null;
    return this.masterKey.unwrap(fingerprint, row.ciphertext);
  }

  generate(label: string): { fingerprint: string; key: Buffer } {
    const key = randomBytes(KEY_BYTES);
    const fingerprint = createHash('sha256').update(key).digest('hex').slice(0, 32);
    this.db
      .prepare(
        `INSERT INTO vault_keyring (label, fingerprint, ciphertext, active, created_at) VALUES (?, ?, ?, 0, ${SQL_NOW})`,
      )
      .run(label, fingerprint, this.masterKey.wrap(fingerprint, key));
    return { fingerprint, key };
  }

  /**
   * Opens every wrapped key, so a wrong master key stops startup before
   * anything is read or written; then wraps every key stored as plain base64
   * before wrapping existed. The wrapped keys are checked first so legacy keys
   * are never wrapped under a master key that does not match the rest.
   *
   * @throws VaultMasterKeyMismatchError when a wrapped key does not open under the master key
   * @throws Error when a legacy value is not a 32-byte key
   */
  secureStoredKeys(): { verified: number; wrapped: number; rewrapped: number } {
    const rows = this.db
      .prepare('SELECT fingerprint, ciphertext FROM vault_keyring WHERE ciphertext IS NOT NULL ORDER BY id')
      .all() as Array<{ fingerprint: string; ciphertext: string }>;
    const legacy = rows.filter((row) => !VaultMasterKey.isWrapped(row.ciphertext));
    // Every wrapped key must open, under the master key or, after a rotation, a previous one,
    // before anything is written.
    const rotated: Array<{ fingerprint: string; key: Buffer }> = [];
    for (const row of rows) {
      if (!VaultMasterKey.isWrapped(row.ciphertext)) continue;
      const underPrevious = this.openUnderPrevious(row.fingerprint, row.ciphertext);
      if (underPrevious) rotated.push({ fingerprint: row.fingerprint, key: underPrevious });
    }
    const store = this.db.prepare('UPDATE vault_keyring SET ciphertext = ? WHERE fingerprint = ?');
    for (const row of legacy) {
      store.run(this.masterKey.wrap(row.fingerprint, Buffer.from(row.ciphertext, 'base64')), row.fingerprint);
    }
    for (const { fingerprint, key } of rotated) store.run(this.masterKey.wrap(fingerprint, key), fingerprint);
    return { verified: rows.length - legacy.length - rotated.length, wrapped: legacy.length, rewrapped: rotated.length };
  }

  /**
   * Null when `wrapped` opens under the master key; the data key when it opens only under a
   * previous master key, so the caller re-wraps it.
   *
   * @throws VaultMasterKeyMismatchError when it opens under neither
   */
  private openUnderPrevious(fingerprint: string, wrapped: string): Buffer | null {
    try {
      this.masterKey.unwrap(fingerprint, wrapped);
      return null;
    } catch (err) {
      if (!(err instanceof VaultMasterKeyMismatchError)) throw err;
      for (const previous of this.previousMasterKeys) {
        try {
          return previous.unwrap(fingerprint, wrapped);
        } catch (previousErr) {
          if (!(previousErr instanceof VaultMasterKeyMismatchError)) throw previousErr;
        }
      }
      throw err;
    }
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
   * `activeFingerprint` names and any other key still active. Values sealed or stored under the retired key
   * stay readable while the KMS still resolves it.
   *
   * @throws Error when the KMS does not produce a 32-byte key.
   */
  rotate(activeFingerprint: string, label: string): VaultKeyringEntry {
    const next = this.kms.generate(label);
    if (!next.key || next.key.length !== KEY_BYTES) {
      throw new Error('KMS must produce a 32-byte AES-256 key');
    }
    const tx = this.db.transaction(() => {
      this.db.prepare(`UPDATE vault_secrets SET rotated_at = ${SQL_NOW}`).run();
      // The old key steps down first: at most one key may be active. Whatever key is active
      // steps down too, so a caller naming a stale key never leaves two keys active.
      this.db
        .prepare(`UPDATE vault_keyring SET active = 0, rotated_at = ${SQL_NOW} WHERE fingerprint = ? OR active = 1`)
        .run(activeFingerprint);
      this.activate(next.fingerprint, label);
    });
    tx();
    return this.listKeyring().find((k) => k.fingerprint === next.fingerprint)!;
  }

  /**
   * Make the key `fingerprint` active under `label`. A KMS that keeps its keys
   * in the keyring (LocalKms) has already stored it wrapped; for one that keeps
   * them elsewhere the keyring records only the fingerprint, never the key.
   */
  private activate(fingerprint: string, label: string): void {
    const updated = this.db
      .prepare('UPDATE vault_keyring SET active = 1, label = ? WHERE fingerprint = ?')
      .run(label, fingerprint).changes;
    if (updated === 0) {
      this.db
        .prepare(`INSERT INTO vault_keyring (label, fingerprint, ciphertext, active, created_at) VALUES (?, ?, NULL, 1, ${SQL_NOW})`)
        .run(label, fingerprint);
    }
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
    return this.reencryptAll(fromFingerprint, fromKey, toFingerprint, toKey);
  }

  /**
   * Prepare the keyring at startup, before any secret is read, in one
   * immediate transaction; running it again changes nothing. It:
   *
   * 1. opens every wrapped key, failing on a master key that does not match;
   * 2. wraps every key stored as plain base64 before wrapping existed;
   * 3. makes a fresh wrapped key active when none is (a fresh install, or one
   *    whose development key migration 130 retired);
   * 4. when the development key's marker row is still there, moves every
   *    secret and every sealed value it encrypted onto the active key and
   *    deletes the marker, after which nothing resolves that key again.
   *
   * @throws VaultMasterKeyMismatchError when a stored key does not open under the master key
   * @throws Error when a legacy key or a development-key value cannot be read, leaving everything as it was
   */
  secureKeyring(): VaultKeyringSecuring {
    return this.db.transaction((): VaultKeyringSecuring => {
      const { verified, wrapped, rewrapped } = this.kms.secureStoredKeys();
      const active = this.activeKey();
      const devMarker = this.db.prepare('SELECT 1 FROM vault_keyring WHERE fingerprint = ?').get(DEV_KEY_FINGERPRINT);
      let reencryptedSecrets = 0;
      let resealedValues = 0;
      if (devMarker) {
        const devKey = devKeyBytes();
        reencryptedSecrets = this.reencryptAll(DEV_KEY_FINGERPRINT, devKey, active.fingerprint, active.key);
        resealedValues = this.resealFromDevelopmentKey(devKey, active);
        this.db.prepare('DELETE FROM vault_keyring WHERE fingerprint = ?').run(DEV_KEY_FINGERPRINT);
      }
      return {
        verifiedKeys: verified,
        wrappedKeys: wrapped,
        rewrappedKeys: rewrapped,
        retiredDevelopmentKey: devMarker !== undefined,
        reencryptedSecrets,
        resealedValues,
        activeFingerprint: active.fingerprint,
      };
    }).immediate();
  }

  /**
   * Re-seal under `active` every value {@link seal} sealed with the
   * development key, wherever a sealed value is kept: a model task's stored
   * endpoint key and URL ({@link MODEL_TASK_SEALED_PATHS}) and a node
   * checkpoint's tool calls ({@link REVIEW_TOOL_CALLS_KEY}). The rest of each
   * document is left as it was. Returns how many values were re-sealed.
   */
  private resealFromDevelopmentKey(devKey: Buffer, active: { fingerprint: string; key: Buffer }): number {
    const prefix = `${DEV_KEY_FINGERPRINT}${SEAL_SEPARATOR}`;
    const reseal = (sealed: string): string => `${active.fingerprint}${SEAL_SEPARATOR}${encrypt(decrypt(sealed.slice(prefix.length), devKey), active.key)}`;
    let resealed = 0;
    const findJobs = this.db.prepare(
      `SELECT id, json_extract(input_json, ?) AS sealed FROM execution_jobs
       WHERE kind = 'model-task' AND json_type(input_json, ?) = 'text' AND substr(json_extract(input_json, ?), 1, ?) = ?`,
    );
    const updateJob = this.db.prepare('UPDATE execution_jobs SET input_json = json_set(input_json, ?, ?) WHERE id = ?');
    for (const path of MODEL_TASK_SEALED_PATHS) {
      const rows = findJobs.all(path, path, path, prefix.length, prefix) as Array<{ id: string; sealed: string }>;
      for (const row of rows) {
        updateJob.run(path, reseal(row.sealed), row.id);
        resealed++;
      }
    }
    const toolCallsPath = `$.${REVIEW_TOOL_CALLS_KEY}`;
    const checkpoints = this.db.prepare(
      `SELECT rowid AS id, json_extract(metadata, ?) AS sealed FROM execution_checkpoints
       WHERE json_type(metadata, ?) = 'text' AND substr(json_extract(metadata, ?), 1, ?) = ?`,
    ).all(toolCallsPath, toolCallsPath, toolCallsPath, prefix.length, prefix) as Array<{ id: number; sealed: string }>;
    const updateCheckpoint = this.db.prepare('UPDATE execution_checkpoints SET metadata = json_set(metadata, ?, ?) WHERE rowid = ?');
    for (const row of checkpoints) {
      updateCheckpoint.run(toolCallsPath, reseal(row.sealed), row.id);
      resealed++;
    }
    return resealed;
  }

  /**
   * {@link reencryptAllFromKey} with both keys already in hand, so the
   * development key, which no KMS resolves, can be moved off too.
   */
  private reencryptAll(fromFingerprint: string, fromKey: Buffer, toFingerprint: string, toKey: Buffer): number {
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

  /**
   * The active key, made from the KMS first when there is none (a keyring
   * whose development key migration 130 retired, before startup ran
   * {@link secureKeyring}). The check is repeated under the write lock, so two
   * writers never both make one.
   */
  private activeKey(): { fingerprint: string; key: Buffer } {
    const activeFingerprint = (): string | undefined => (this.db
      .prepare('SELECT fingerprint FROM vault_keyring WHERE active = 1')
      .get() as { fingerprint: string } | undefined)?.fingerprint;
    const fingerprint = activeFingerprint() ?? this.db.transaction((): string => {
      const existing = activeFingerprint();
      if (existing) return existing;
      const next = this.kms.generate(FIRST_KEY_LABEL);
      this.activate(next.fingerprint, FIRST_KEY_LABEL);
      return next.fingerprint;
    }).immediate();
    const key = this.kms.resolve(fingerprint);
    if (!key) throw new Error(`KMS cannot resolve active key ${fingerprint}`);
    return { fingerprint, key };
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
