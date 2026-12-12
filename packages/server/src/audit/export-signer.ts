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
  /**
   * Public keys this deployment signed with before a rotation, so files signed
   * earlier still verify by their key id. Never contains the current key.
   */
  readonly retiredVerificationKeys: readonly ExportVerificationKey[];

  private constructor(privateKey: KeyObject, retired: readonly ExportVerificationKey[]) {
    this.#privateKey = privateKey;
    const publicKeyPem = createPublicKey(privateKey).export({ format: 'pem', type: 'spki' }).toString();
    this.verificationKey = { algorithm: EXPORT_SIGNATURE_ALGORITHM, keyId: fingerprintSpki(publicKeyPem), publicKeyPem };
    // An operator often appends the new key to the retired file during a rotation; serve it once, as current.
    const byKeyId = new Map<string, ExportVerificationKey>();
    for (const key of retired) {
      if (key.keyId !== this.verificationKey.keyId && !byKeyId.has(key.keyId)) byKeyId.set(key.keyId, key);
    }
    this.retiredVerificationKeys = [...byKeyId.values()];
  }

  /**
   * Builds a signer from a PKCS#8 PEM Ed25519 private key.
   *
   * @throws Error when the text is not a PEM private key or the key is not Ed25519.
   *   The message never echoes the key text.
   */
  static fromPrivateKeyPem(pem: string, retired: readonly ExportVerificationKey[] = []): ExportSigner {
    let key: KeyObject;
    try {
      key = createPrivateKey({ key: pem, format: 'pem' });
    } catch {
      throw new Error('the export signing key is not a PEM private key');
    }
    if (key.asymmetricKeyType !== EXPORT_SIGNATURE_ALGORITHM) {
      throw new Error(`the export signing key must be Ed25519, not ${key.asymmetricKeyType ?? 'unknown'}`);
    }
    return new ExportSigner(key, retired);
  }

  /** Returns the base64 Ed25519 signature of `body` (UTF-8 when a string). */
  sign(body: string | Buffer): string {
    const bytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
    return sign(null, bytes, this.#privateKey).toString('base64');
  }
}

const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/g;

/**
 * Parses the retired export verification keys: one or more SPKI PEM Ed25519
 * public keys, in any order. Text outside the PEM blocks (such as a comment
 * naming each key) is ignored.
 *
 * @throws Error when the text has no public key, holds any other kind of PEM
 *   block (a private key put there by mistake is refused, not served), or a
 *   key is not Ed25519. The message names the block, never its text.
 */
export function parseRetiredVerificationKeys(text: string): ExportVerificationKey[] {
  const keys: ExportVerificationKey[] = [];
  let index = 0;
  for (const match of text.matchAll(PEM_BLOCK)) {
    index += 1;
    if (match[1] !== 'PUBLIC KEY') {
      throw new Error(`block ${index} is a ${match[1] ?? 'unknown'} block; only PUBLIC KEY blocks are allowed`);
    }
    let key: KeyObject;
    try {
      key = createPublicKey({ key: match[0], format: 'pem' });
    } catch {
      throw new Error(`block ${index} is not a valid public key`);
    }
    if (key.asymmetricKeyType !== EXPORT_SIGNATURE_ALGORITHM) {
      throw new Error(`block ${index} must be an Ed25519 key, not ${key.asymmetricKeyType ?? 'unknown'}`);
    }
    const publicKeyPem = key.export({ format: 'pem', type: 'spki' }).toString();
    keys.push({ algorithm: EXPORT_SIGNATURE_ALGORITHM, keyId: fingerprintSpki(publicKeyPem), publicKeyPem });
  }
  if (keys.length === 0) throw new Error('the file holds no PEM public key');
  return keys;
}

async function readKeyFile(variable: string, path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'read failed';
    throw new Error(`${variable}: cannot read ${path} (${code})`, { cause: error });
  }
}

/** Where {@link loadExportSigner} reads the signing key and the retired public keys. */
export interface ExportSigningFiles {
  /** `PROMPTSHEON_EXPORT_SIGNING_KEY_FILE`: the current PKCS#8 PEM Ed25519 private key. */
  privateKeyFile: string;
  /** `PROMPTSHEON_EXPORT_SIGNING_RETIRED_KEYS_FILE`: SPKI PEM public keys of earlier signing keys. */
  retiredPublicKeysFile?: string;
}

/**
 * Reads the export signing key named by `PROMPTSHEON_EXPORT_SIGNING_KEY_FILE`
 * and, when configured, the retired public keys named by
 * `PROMPTSHEON_EXPORT_SIGNING_RETIRED_KEYS_FILE`. Called once at startup so a
 * missing or malformed file stops the server instead of leaving exports
 * silently unsigned or old files unverifiable.
 *
 * @throws Error naming the variable and path, never the key text.
 */
export async function loadExportSigner(files: ExportSigningFiles): Promise<ExportSigner> {
  const pem = await readKeyFile('PROMPTSHEON_EXPORT_SIGNING_KEY_FILE', files.privateKeyFile);
  let retired: ExportVerificationKey[] = [];
  if (files.retiredPublicKeysFile !== undefined) {
    const text = await readKeyFile('PROMPTSHEON_EXPORT_SIGNING_RETIRED_KEYS_FILE', files.retiredPublicKeysFile);
    try {
      retired = parseRetiredVerificationKeys(text);
    } catch (error) {
      throw new Error(`PROMPTSHEON_EXPORT_SIGNING_RETIRED_KEYS_FILE: ${files.retiredPublicKeysFile}: ${(error as Error).message}`, { cause: error });
    }
  }
  try {
    return ExportSigner.fromPrivateKeyPem(pem, retired);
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
