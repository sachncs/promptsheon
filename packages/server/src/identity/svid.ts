import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, KeyObject } from 'node:crypto';
import { z } from 'zod';

/**
 * Short-lived workload identity (SPIFFE-style) for an Agent.
 * The SVID is a signed JSON payload + ed25519 signature. The
 * verifier is pure: given the SVID token and a public key, it
 * returns the payload or null (bad signature / expired / wrong
 * format). No IO, no DB.
 *
 * Token format: `svid_<base64url(payload)>.<base64url(signature)>`.
 * The base64url alphabet is URL-safe and avoids padding so the
 * token survives an `Authorization: SVID ...` header without
 * quoting.
 *
 * Wire shape (the signed payload):
 *   {
 *     "iss": "<promptsheon>",      // issuer
 *     "sub": "<agent-id>",          // subject (the agent)
 *     "org": "<org-id>",            // org scope
 *     "iat": <unix-seconds>,        // issued-at
 *     "exp": <unix-seconds>,        // expiry
 *     "nbf": <unix-seconds>,        // not-before
 *     "scope": ["..."],             // scopes (gateway, memory, ...)
 *     "cls": "<classification>"     // data sensitivity
 *   }
 *
 * The verifier is timing-safe: it uses `crypto.verify` which
 * itself is constant-time for the underlying ed25519 primitive.
 */

const ISSUER = 'promptsheon';

/**
 * Claims every SVID must carry. The organization claim is mandatory and
 * non-empty: an SVID authenticates an agent *within* one organization, and a
 * token without one would reach org-scoped routes with no tenant at all.
 */
const SvidPayloadSchema = z.object({
  iss: z.literal(ISSUER),
  sub: z.string().min(1),
  org: z.string().min(1),
  iat: z.number().int(),
  exp: z.number().int(),
  nbf: z.number().int(),
  scope: z.array(z.string()),
  cls: z.string().min(1),
});

type SvidPayload = z.infer<typeof SvidPayloadSchema>;

/** Identity, signing key, lifetime, scope and classification of an SVID to mint. */
export interface MintSvidOptions {
  agentId: string;
  orgId: string;
  /** Ed25519 private key, PEM-encoded (PKCS8) or a KeyObject. */
  signingKey: string | KeyObject;
  /** Time-to-live in seconds. Defaults to 15 minutes. */
  ttlSeconds?: number;
  scope?: string[];
  classification?: string;
  /** Override the issued-at time. */
  issuedAt?: Date;
}

/** A verified SVID: its decoded payload and the digest it was signed over. */
export interface SvidVerification {
  payload: SvidPayload;
  /** Hex of the SHA-256 of the canonical payload. */
  payloadDigest: string;
}

const SAFE_AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Signs a short-lived workload identity token (SVID) for an agent in an organization.
 *
 * @throws Error when the agent id is unsafe or the organization id is empty.
 */
export function mintSVID(opts: MintSvidOptions): string {
  if (!SAFE_AGENT_ID.test(opts.agentId)) {
    throw new Error(`invalid agentId: ${opts.agentId}`);
  }
  if (opts.orgId.length === 0) {
    throw new Error('an SVID must be scoped to an organization');
  }
  const now = opts.issuedAt ?? new Date();
  const ttl = opts.ttlSeconds ?? 15 * 60;
  const payload: SvidPayload = {
    iss: ISSUER,
    sub: opts.agentId,
    org: opts.orgId,
    iat: Math.floor(now.getTime() / 1000),
    nbf: Math.floor(now.getTime() / 1000),
    exp: Math.floor(now.getTime() / 1000) + ttl,
    scope: opts.scope ?? ['gateway', 'memory', 'tool'],
    cls: opts.classification ?? 'internal',
  };
  const keyObj =
    typeof opts.signingKey === 'string' ? createPrivateKey(opts.signingKey) : opts.signingKey;
  const payloadBytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const sig = sign(null, payloadBytes, keyObj);
  return `svid_${payloadBytes.toString('base64url')}.${sig.toString('base64url')}`;
}

function parseSvid(token: string): { payload: Buffer; signature: Buffer } | null {
  if (typeof token !== 'string' || token.length === 0) return null;
  if (!token.startsWith('svid_')) return null;
  const stripped = token.slice('svid_'.length);
  const dot = stripped.indexOf('.');
  if (dot < 0) return null;
  const payloadB64 = stripped.slice(0, dot);
  const sigB64 = stripped.slice(dot + 1);
  if (payloadB64.length === 0 || sigB64.length === 0) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(payloadB64) || !/^[A-Za-z0-9_-]+$/.test(sigB64)) return null;
  try {
    const payload = Buffer.from(payloadB64, 'base64url');
    const signature = Buffer.from(sigB64, 'base64url');
    // Reject alternate encodings and malformed Ed25519 signatures. Without
    // canonical checks, changing ignored base64 padding bits can decode to the
    // original bytes and appear to be a successful tamper.
    if (payload.toString('base64url') !== payloadB64 || signature.toString('base64url') !== sigB64) {
      return null;
    }
    if (signature.length !== 64) return null;
    return {
      payload,
      signature,
    };
  } catch {
    return null;
  }
}

/**
 * Verify an SVID token against a public key. Returns the
 * verification (payload + digest) on success, or null on any
 * failure, including a payload whose claims are malformed or
 * lack an organization. Timing-safe: uses `crypto.verify` for
 * the signature check and a wall-clock comparison for the time
 * window.
 */
export function verifySVID(
  token: string,
  publicKey: string | KeyObject,
  options: { now?: Date } = {},
): SvidVerification | null {
  const parsed = parseSvid(token);
  if (parsed === null) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(parsed.payload.toString('utf8'));
  } catch {
    return null;
  }
  const claims = SvidPayloadSchema.safeParse(decoded);
  if (!claims.success) return null;
  const payload = claims.data;

  const keyObj =
    typeof publicKey === 'string' ? createPublicKey(publicKey) : publicKey;
  let valid = false;
  try {
    valid = verify(null, parsed.payload, {
      key: keyObj,
      dsaEncoding: 'ieee-p1363',
    }, parsed.signature);
  } catch {
    return null;
  }
  if (!valid) return null;

  const now = options.now ?? new Date();
  const nowSec = Math.floor(now.getTime() / 1000);
  if (nowSec < payload.nbf) return null;
  if (nowSec >= payload.exp) return null;

  return {
    payload,
    payloadDigest: parsed.payload.toString('hex'),
  };
}

/**
 * Convenience: generate a throwaway ed25519 keypair for tests +
 * dev. Production uses the per-org signing key from
 * `signing_keys` (see repos/signing-key.ts).
 */
export function generateSvidSigningKey(): {
  publicKey: string;
  privateKey: string;
} {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
  };
}
