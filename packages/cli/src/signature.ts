import { createPublicKey, verify, type KeyObject } from 'node:crypto';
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
