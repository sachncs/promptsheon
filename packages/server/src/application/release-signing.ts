import { createHash, createPublicKey, verify } from 'node:crypto';
import type { Release } from '@promptsheon/shared';
import { computeManifestHashFromJson } from '../repos/manifest.js';

/** SHA-256 hex digest of a release manifest string, the value a release signature commits to. */
export function releaseManifestHash(manifest: string): string {
  return computeManifestHashFromJson(manifest);
}

/**
 * Canonical bytes that are signed for a release: its id, manifest hash and timestamp. Signer and
 * verifier must both use this.
 */
export function signedReleaseMessage(input: { releaseId: string; manifestHash: string; timestamp: string }): Buffer {
  return createHash('sha256')
    .update(`${input.releaseId}\x1f${input.manifestHash}\x1f${input.timestamp}`)
    .digest();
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
