import { readFile } from 'node:fs/promises';
import { createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';
import type { FastifyReply } from 'fastify';
import { fingerprintSpki } from '../repos/signing-key.js';

/** Signature algorithm of compliance exports. */
export const EXPORT_SIGNATURE_ALGORITHM = 'ed25519';

/**
 * Response headers that carry the detached signature of a compliance export.
 * The signature covers the exact response body bytes, so an auditor saves the
 * body unchanged and verifies it with the deployment's public key.
 */
export const EXPORT_SIGNATURE_HEADERS = {
  /** Base64 Ed25519 signature over the response body. */
  signature: 'x-promptsheon-signature',
  /** SHA-256 fingerprint of the signing key's SPKI DER encoding, in hex. */
  keyId: 'x-promptsheon-signature-key-id',
  /** Always {@link EXPORT_SIGNATURE_ALGORITHM}. */
  algorithm: 'x-promptsheon-signature-algorithm',
} as const;

/** The public half of the export signing key, as served to auditors. */
export interface ExportVerificationKey {
  algorithm: typeof EXPORT_SIGNATURE_ALGORITHM;
  /** SHA-256 fingerprint of the SPKI DER encoding, in hex; matches the signature key-id header. */
  keyId: string;
  /** SPKI PEM encoding of the Ed25519 public key. */
  publicKeyPem: string;
}

/**
 * Signs compliance exports with the deployment's Ed25519 key. The private key
 * lives in a private field: it is not enumerable, so it cannot reach a log or a
 * response through serialization of the signer.
 */
export class ExportSigner {
  readonly #privateKey: KeyObject;
  /** The key auditors verify against. */
  readonly verificationKey: ExportVerificationKey;

  private constructor(privateKey: KeyObject) {
    this.#privateKey = privateKey;
    const publicKeyPem = createPublicKey(privateKey).export({ format: 'pem', type: 'spki' }).toString();
    this.verificationKey = { algorithm: EXPORT_SIGNATURE_ALGORITHM, keyId: fingerprintSpki(publicKeyPem), publicKeyPem };
  }

  /**
   * Builds a signer from a PKCS#8 PEM Ed25519 private key.
   *
   * @throws Error when the text is not a PEM private key or the key is not Ed25519.
   *   The message never echoes the key text.
   */
  static fromPrivateKeyPem(pem: string): ExportSigner {
    let key: KeyObject;
    try {
      key = createPrivateKey({ key: pem, format: 'pem' });
    } catch {
      throw new Error('the export signing key is not a PEM private key');
    }
    if (key.asymmetricKeyType !== EXPORT_SIGNATURE_ALGORITHM) {
      throw new Error(`the export signing key must be Ed25519, not ${key.asymmetricKeyType ?? 'unknown'}`);
    }
    return new ExportSigner(key);
  }

  /** Returns the base64 Ed25519 signature of `body` (UTF-8 when a string). */
  sign(body: string | Buffer): string {
    const bytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
    return sign(null, bytes, this.#privateKey).toString('base64');
  }
}

/**
 * Reads the export signing key named by `PROMPTSHEON_EXPORT_SIGNING_KEY_FILE`.
 * Called once at startup so a missing or malformed key stops the server
 * instead of leaving exports silently unsigned.
 *
 * @throws Error naming the variable and path, never the key text.
 */
export async function loadExportSigner(privateKeyFile: string): Promise<ExportSigner> {
  let pem: string;
  try {
    pem = await readFile(privateKeyFile, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'read failed';
    throw new Error(`PROMPTSHEON_EXPORT_SIGNING_KEY_FILE: cannot read ${privateKeyFile} (${code})`, { cause: error });
  }
  try {
    return ExportSigner.fromPrivateKeyPem(pem);
  } catch (error) {
    throw new Error(`PROMPTSHEON_EXPORT_SIGNING_KEY_FILE: ${(error as Error).message}`, { cause: error });
  }
}

/**
 * Sends `document` as JSON. With a signer, the body is serialized here, signed
 * as sent, and the detached signature travels in {@link EXPORT_SIGNATURE_HEADERS};
 * without one the document is sent unsigned.
 */
export function sendSignedJson(reply: FastifyReply, signer: ExportSigner | undefined, document: unknown): FastifyReply {
  const body = JSON.stringify(document);
  reply.type('application/json; charset=utf-8');
  if (signer) {
    reply.header(EXPORT_SIGNATURE_HEADERS.signature, signer.sign(body));
    reply.header(EXPORT_SIGNATURE_HEADERS.keyId, signer.verificationKey.keyId);
    reply.header(EXPORT_SIGNATURE_HEADERS.algorithm, EXPORT_SIGNATURE_ALGORITHM);
  }
  return reply.send(body);
}
