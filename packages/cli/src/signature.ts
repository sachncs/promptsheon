import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { BadArgsError } from './errors.js';

/**
 * Header that carries the base64 Ed25519 signature of a signed export. Mirrors
 * `EXPORT_SIGNATURE_HEADERS` in the server's `audit/export-signer.ts`.
 */
export const EXPORT_SIGNATURE_HEADER = 'x-promptsheon-signature';
/** Header that carries the fingerprint of the key that signed an export. */
export const EXPORT_SIGNATURE_KEY_ID_HEADER = 'x-promptsheon-signature-key-id';

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Parses an Ed25519 public key in SPKI PEM form.
 *
 * @throws BadArgsError when the text is not a PEM public key or not Ed25519.
 */
export function parseEd25519PublicKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPublicKey({ key: pem, format: 'pem' });
  } catch {
    throw new BadArgsError('the public key is not a PEM public key');
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new BadArgsError(`the public key must be Ed25519, not ${key.asymmetricKeyType ?? 'unknown'}`);
  }
  return key;
}

/**
 * True when `signature` (base64, surrounding whitespace ignored) is a valid
 * Ed25519 signature of exactly `data` under `publicKey`. A malformed
 * signature is reported as invalid rather than thrown, since a tampered
 * signature file is the case being checked for.
 */
export function verifyDetachedSignature(data: Buffer, signature: string, publicKey: KeyObject): boolean {
  const text = signature.trim();
  if (!BASE64.test(text)) return false;
  const bytes = Buffer.from(text, 'base64');
  // Reject non-canonical encodings so a changed signature file never decodes to the original bytes.
  if (bytes.toString('base64') !== text) return false;
  return verify(null, data, publicKey, bytes);
}

/** An Ed25519 public key from a keyring file, with the key id the server puts in the key-id header. */
export interface KeyringKey {
  /** SHA-256 of the key's SPKI DER encoding, in hex. Mirrors the server's `fingerprintSpki`. */
  keyId: string;
  key: KeyObject;
}

const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/g;

/** Returns the key id of `key`: the SHA-256 of its SPKI DER encoding, in hex. */
export function keyIdOf(key: KeyObject): string {
  return createHash('sha256').update(key.export({ format: 'der', type: 'spki' })).digest('hex');
}

/**
 * Parses a keyring: one or more SPKI PEM Ed25519 public keys, such as the
 * output of `evidence signing-keys`. Text outside the PEM blocks is ignored;
 * any other kind of PEM block is refused.
 *
 * @throws BadArgsError when the text holds no public key, another kind of PEM block, or a key that is not Ed25519.
 */
export function parsePublicKeyring(text: string): KeyringKey[] {
  const keys: KeyringKey[] = [];
  for (const match of text.matchAll(PEM_BLOCK)) {
    if (match[1] !== 'PUBLIC KEY') throw new BadArgsError(`the key file holds a ${match[1] ?? 'unknown'} block; only PUBLIC KEY blocks are allowed`);
    const key = parseEd25519PublicKey(match[0]);
    keys.push({ keyId: keyIdOf(key), key });
  }
  if (keys.length === 0) throw new BadArgsError('the public key is not a PEM public key');
  return keys;
}

/**
 * A detached signature as saved in `<file>.sig`: a JSON object naming the
 * algorithm and the signing key, so a verifier with several keys picks the
 * right one. The console's downloads save the same format.
 */
export interface SignatureSidecar {
  algorithm: 'ed25519';
  /** Key id from the signature key-id header; null when the server sent none. */
  keyId: string | null;
  /** Base64 Ed25519 signature over the saved file's exact bytes. */
  signature: string;
}

/** Serializes a {@link SignatureSidecar} as one line of JSON. */
export function formatSignatureSidecar(signature: string, keyId: string | null): string {
  const sidecar: SignatureSidecar = { algorithm: 'ed25519', keyId, signature };
  return `${JSON.stringify(sidecar)}\n`;
}

const KEY_ID = /^[0-9a-f]{64}$/;

/**
 * Reads a signature file: a {@link SignatureSidecar}, or the bare base64
 * signature earlier CLI versions wrote (which names no key). Returns null when
 * the text is neither, since a damaged signature file is a failed verification.
 */
export function parseSignatureSidecar(text: string): Pick<SignatureSidecar, 'keyId' | 'signature'> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return { keyId: null, signature: trimmed };
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { algorithm, keyId, signature } = value as Record<string, unknown>;
  if (algorithm !== 'ed25519' || typeof signature !== 'string') return null;
  if (keyId !== null && (typeof keyId !== 'string' || !KEY_ID.test(keyId))) return null;
  return { keyId, signature };
}
