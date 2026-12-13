import { DocPage, DocNext, DocCurl } from '@/components/brand/doc-page';

export const metadata = {
  title: 'Vault & secret manager · Promptsheon',
};

export default function VaultDoc() {
  return (
    <DocPage
      title="Vault & secret manager"
      subtitle="AES-256-GCM at rest with a swappable KMS. Single-row keyring with rotation."
    >
      <h2>Storage shape</h2>
      <p>Every secret lives in <code>vault_secrets</code>; every key version lives in <code>vault_keyring</code>.
        A partial unique index enforces exactly one active key.</p>
      <p>Each key in the keyring is stored wrapped under a master key that lives only in configuration,{' '}
        <code>PROMPTSHEON_VAULT_MASTER_KEY</code> (32 bytes, e.g. <code>openssl rand -hex 32</code>), so the
        database or a backup alone opens no secret; the database refuses an unwrapped key. Production refuses to start
        without a master key. To rotate it, start once with the new key there and the old one in{' '}
        <code>PROMPTSHEON_VAULT_PREVIOUS_MASTER_KEY</code>: every key is re-wrapped under the new one.</p>

      <h2>Organization surface</h2>
      <p>An organization&apos;s admin writes and lists that organization&apos;s secrets only. The list carries names and
        fingerprints, never values; any other member gets <code>403 FORBIDDEN</code>.</p>
      <DocCurl cmd="POST /api/orgs/:id/signing-keys   (PEM/SPKI ED25519)" />
      <DocCurl cmd="POST /api/vault/secrets         (write)" />
      <DocCurl cmd="GET  /api/vault/secrets          (list)" />

      <h2>Platform operator surface</h2>
      <p>One key encrypts every organization&apos;s secrets, so reading the keyring and rotating the key are for
        the platform operator: an admin of the organization named by <code>PROMPTSHEON_OPERATOR_ORG_ID</code>.
        Any other admin gets <code>403 OPERATOR_ONLY</code>; with the variable unset, no one may while
        authentication is on. A rotation re-encrypts every organization&apos;s secrets in one transaction, and its
        audit entry records <code>scope: &quot;platform&quot;</code>, the operator&apos;s organization and how many
        organizations it moved.</p>
      <DocCurl cmd="GET  /api/vault/keys              (keyring)" />
      <DocCurl cmd="POST /api/vault/keys/rotate      (mint + re-encrypt)" />

      <h2>Swapping to a real KMS</h2>
      <p>The <code>Kms</code> interface is three methods: <code>resolve(fingerprint)</code>,{' '}
        <code>generate(label)</code> and <code>secureStoredKeys()</code>, which checks at startup that every stored
        key opens. No cloud adapter ships with Promptsheon, and the organization settings API refuses any key provider
        but <code>local</code>; to use AWS Secrets Manager, Vault or Doppler, implement the interface and pass it to the
        vault. The rest of the vault never touches the cipher directly.</p>

      <DocNext href="/docs/signing" label="Operator signing keys" />
    </DocPage>
  );
}
