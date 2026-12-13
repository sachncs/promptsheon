import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** Bytes of an AES-256 key: the master key and every data key it wraps. */
const KEY_BYTES = 32;
/** AES-GCM nonce and authentication tag sizes, in bytes, of every wrapped key. */
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

/**
 * Marks a keyring value as a data key wrapped under the master key. Migration
 * 130 refuses, by trigger, any keyring value without it, so an unwrapped key
 * can never be written to the database again; the version leaves room for a
 * different wrapping scheme without guessing at old values.
 */
const WRAPPED_PREFIX = 'kek-v1:';

/**
 * Seed of the development master key. It is in the source, so anything
 * wrapped under it is readable by whoever holds the database: it only keeps
 * local installs and tests working without configuration, and production
 * refuses to start without a configured key.
 */
const DEVELOPMENT_SEED = 'promptsheon-development-vault-master-key';

const HEX_KEY = /^[0-9a-fA-F]{64}$/;
/** Standard base64 of 32 bytes: 43 characters and one optional `=` of padding. */
const BASE64_KEY = /^[A-Za-z0-9+/]{43}=?$/;

/** Where a {@link VaultMasterKey} came from: the operator's configuration, or derived from the source for development. */
export type VaultMasterKeyOrigin = 'configured' | 'development';

/**
 * Raised when a wrapped data key does not open under the master key: the
 * configured master key is not the one that wrapped the keyring (or the row
 * was altered or moved to another fingerprint). Reading a secret never falls
 * back to anything else, so a wrong master key cannot yield garbage.
 */
export class VaultMasterKeyMismatchError extends Error {
  constructor(readonly fingerprint: string) {
    super(`the vault master key does not match the key that wrapped vault key ${fingerprint}: check PROMPTSHEON_VAULT_MASTER_KEY`);
    this.name = 'VaultMasterKeyMismatchError';
  }
}

/**
 * The key-encryption key of the vault. Every data key in the vault keyring is
 * stored wrapped under it (AES-256-GCM, with the data key's fingerprint as
 * associated data, so a wrapped key moved to another row does not open), and
 * the master key itself is never written to the database.
 */
export class VaultMasterKey {
  private constructor(
    private readonly key: Buffer,
    /** Whether the operator configured the key or it was derived for development. */
    readonly origin: VaultMasterKeyOrigin,
  ) {}

  /**
   * Parses a configured master key: 32 bytes as 64 hex digits or as standard
   * base64. The error names `variable` and never echoes the value.
   *
   * @throws Error when `raw` is not exactly 32 bytes in either encoding
   */
  static parse(raw: string, variable: string): VaultMasterKey {
    const value = raw.trim();
    if (HEX_KEY.test(value)) return new VaultMasterKey(Buffer.from(value, 'hex'), 'configured');
    if (BASE64_KEY.test(value)) {
      const key = Buffer.from(value, 'base64');
      if (key.length === KEY_BYTES) return new VaultMasterKey(key, 'configured');
    }
    throw new Error(`${variable} must be 32 bytes, encoded as 64 hex digits or as base64`);
  }

  /** The development master key, derived from the source; see {@link DEVELOPMENT_SEED}. */
  static development(): VaultMasterKey {
    return new VaultMasterKey(createHash('sha256').update(DEVELOPMENT_SEED).digest(), 'development');
  }

  /** Whether `stored` is a keyring value {@link wrap} produced, rather than a key stored before wrapping. */
  static isWrapped(stored: string): boolean {
    return stored.startsWith(WRAPPED_PREFIX);
  }

  /** Whether this is the development key, whatever its origin: a configured copy of it protects nothing either. */
  isDevelopmentKey(): boolean {
    return timingSafeEqual(this.key, VaultMasterKey.development().key);
  }

  /**
   * Wraps the data key `dataKey` whose fingerprint is `fingerprint`.
   *
   * @throws Error when `dataKey` is not a 32-byte key
   */
  wrap(fingerprint: string, dataKey: Buffer): string {
    if (dataKey.length !== KEY_BYTES) throw new Error(`vault key ${fingerprint} is not a 32-byte AES-256 key`);
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv, { authTagLength: AUTH_TAG_BYTES });
    cipher.setAAD(Buffer.from(fingerprint, 'utf-8'));
    const encrypted = Buffer.concat([cipher.update(dataKey), cipher.final()]);
    return `${WRAPPED_PREFIX}${Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64')}`;
  }

  /**
   * Opens a data key {@link wrap} wrapped for `fingerprint`.
   *
   * @throws VaultMasterKeyMismatchError when it does not open under this master key for `fingerprint`
   * @throws Error when `wrapped` is not a wrapped key at all
   */
  unwrap(fingerprint: string, wrapped: string): Buffer {
    if (!VaultMasterKey.isWrapped(wrapped)) throw new Error(`vault key ${fingerprint} is not stored wrapped under the master key`);
    const blob = Buffer.from(wrapped.slice(WRAPPED_PREFIX.length), 'base64');
    if (blob.length !== IV_BYTES + AUTH_TAG_BYTES + KEY_BYTES) throw new VaultMasterKeyMismatchError(fingerprint);
    const decipher = createDecipheriv('aes-256-gcm', this.key, blob.subarray(0, IV_BYTES), { authTagLength: AUTH_TAG_BYTES });
    decipher.setAAD(Buffer.from(fingerprint, 'utf-8'));
    decipher.setAuthTag(blob.subarray(IV_BYTES, IV_BYTES + AUTH_TAG_BYTES));
    try {
      return Buffer.concat([decipher.update(blob.subarray(IV_BYTES + AUTH_TAG_BYTES)), decipher.final()]);
    } catch {
      // GCM authenticates the master key, the fingerprint and the bytes alike; any of them wrong lands here.
      throw new VaultMasterKeyMismatchError(fingerprint);
    }
  }
}
