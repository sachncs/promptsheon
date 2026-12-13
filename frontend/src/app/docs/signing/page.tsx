import { DocPage, DocNext } from '@/components/brand/doc-page';

export const metadata = {
  title: 'Signing · Promptsheon',
};

export default function SigningDoc() {
  return (
    <DocPage
      title="Operator signing keys"
      subtitle="ed25519 detached signatures produced off-box. Anchor trust on the operator&apos;s HSM."
    >
      <h2>Why operator-managed keys?</h2>
      <p>Provenance is meaningful only when the private key never leaves the operator&apos;s machine. Promptsheon
        records the public half and the detached signature; the platform never sees the secret.</p>

      <h2>Workflow</h2>
      <ol>
        <li>Operator generates an ed25519 keypair locally.</li>
        <li><code>POST /api/orgs/:id/signing-keys</code> with the PEM public key. Fingerprint is computed as sha256(SPKI DER).</li>
        <li>Before the merge, the operator signs <code>sha256(oid | ref | authorId | signedAt)</code> with their private key,
          using the commit&apos;s own <code>ref</code> and <code>authorId</code> and a <code>signedAt</code> timestamp of their choosing.</li>
        <li><code>POST /api/commits/:oid/sign</code> with <code>keyId</code>, <code>signature</code> and the same <code>signedAt</code>.</li>
        <li>A repository that requires signed releases merges, and tags, only commits whose signature verifies.</li>
        <li><code>GET /api/commits/:oid/verify</code> re-derives and checks.</li>
      </ol>

      <h2>Rotation</h2>
      <p>Old signatures remain verifiable across keys (the key fingerprint is part of the commit row).
        Revoke a key to disallow signing of new commits while preserving historical verification.</p>

      <DocNext href="/docs/api" label="API reference" />
    </DocPage>
  );
}
