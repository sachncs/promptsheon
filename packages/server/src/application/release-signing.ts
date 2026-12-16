import { createHash, createPublicKey, verify } from 'node:crypto';
import type { Release, ReleaseSigningPayload } from '@promptsheon/shared';
import { computeManifestHashFromJson } from '../repos/manifest.js';

/** SHA-256 hex digest of a release manifest string, the value a release signature commits to. */
export function releaseManifestHash(manifest: string): string {
  return computeManifestHashFromJson(manifest);
}

/** What a release signature covers: the release, its manifest and when it was signed. */
interface ReleaseSigningInput {
  releaseId: string;
  manifestHash: string;
  timestamp: string;
}

/** The text whose SHA-256 digest a release signature signs: the fields joined by U+001F. */
export function signedReleaseText(input: ReleaseSigningInput): string {
  return `${input.releaseId}\x1f${input.manifestHash}\x1f${input.timestamp}`;
}

/**
 * Canonical bytes that are signed for a release: the SHA-256 digest of {@link signedReleaseText}.
 * Signer and verifier must both use this.
 */
export function signedReleaseMessage(input: ReleaseSigningInput): Buffer {
  return createHash('sha256').update(signedReleaseText(input)).digest();
}

/**
 * Everything an operator needs to sign `release` at `signedAt`, built by the same functions the
 * verifier uses, so what the console shows is exactly what `POST /api/releases/:id/sign` checks.
 */
export function releaseSigningPayload(release: Pick<Release, 'id' | 'manifest'>, signedAt: string): ReleaseSigningPayload {
  const input = { releaseId: release.id, manifestHash: releaseManifestHash(release.manifest), timestamp: signedAt };
  const digest = signedReleaseMessage(input);
  return {
    releaseId: release.id,
    manifestHash: input.manifestHash,
    signedAt,
    message: signedReleaseText(input),
    digestHex: digest.toString('hex'),
    digestBase64: digest.toString('base64'),
    algorithm: 'ed25519',
  };
}

/**
 * Verifies a release's signature against a PEM public key. Returns `false` for a missing, malformed
 * or mismatched signature instead of throwing.
 */
export function verifyReleaseSignature(release: Release, publicKeyPem: string): boolean {
  if (!release.signature || !release.signedAt) return false;
  try {
    return verify(
      null,
      signedReleaseMessage({ releaseId: release.id, manifestHash: releaseManifestHash(release.manifest), timestamp: release.signedAt }),
      createPublicKey(publicKeyPem),
      Buffer.from(release.signature, 'base64'),
    );
  } catch {
    return false;
  }
}
