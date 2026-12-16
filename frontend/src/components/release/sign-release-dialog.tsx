'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy } from 'lucide-react';
import { releaseApi, signingKeysApi } from '@/lib/api';
import { nodeSignCommand, opensslSignCommand, OPERATOR_KEY_FILE, visibleSigningMessage } from '@/lib/release-signing';
import { getErrorMessage } from '@/lib/errors';
import { useSession } from '@/hooks/use-session';
import { useToast } from '@/components/brand/toast';
import { QueryError } from '@/components/brand/query-error';
import { ThemedSelect } from '@/components/brand/themed-select';
import { Field } from '@/components/brand/field';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';

/** A labelled value with a copy button, for the exact strings an operator must reuse. */
function CopyableValue({ label, value, display }: { label: string; value: string; display?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return;
    void navigator.clipboard.writeText(value).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    });
  };
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs uppercase tracking-wider text-text-subtle">{label}</span>
        <Button type="button" size="sm" variant="ghost" onClick={copy} aria-label={`Copy ${label.toLowerCase()}`}>
          {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
          <span className="ml-1 text-xs">{copied ? 'Copied' : 'Copy'}</span>
        </Button>
      </div>
      <pre className="max-h-28 overflow-auto whitespace-pre-wrap break-all rounded-md border border-border-subtle bg-surface-0 px-3 py-2 font-mono text-xs text-text-default">
        {display ?? value}
      </pre>
    </div>
  );
}

/**
 * The Sign release dialog. It shows exactly what the operator signs (the server's payload for
 * this release: message, manifest hash, signing time and the SHA-256 digest an Ed25519 key signs),
 * commands that sign it with OpenSSL or Node.js, and a picker of the organization's active keys.
 * The signature is posted with the payload's own signing time, so what is verified is what was
 * shown. The private key never enters the console.
 */
export function SignReleaseDialog({ releaseId, open, onOpenChange, onSigned }: {
  releaseId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSigned: () => Promise<unknown> | void;
}) {
  const session = useSession();
  const orgId = session?.orgId;
  const { toast } = useToast();
  const qc = useQueryClient();
  const [keyId, setKeyId] = useState('');
  const [signature, setSignature] = useState('');

  // A fresh payload each time the dialog opens, so its signing time is the moment of signing.
  const payload = useQuery({
    queryKey: ['release', releaseId, 'signing-payload'],
    queryFn: () => releaseApi.signingPayload(releaseId),
    enabled: open,
    staleTime: Infinity,
    gcTime: 0,
  });
  const keys = useQuery({
    queryKey: ['signing-keys', orgId],
    queryFn: () => signingKeysApi.list(orgId!),
    enabled: open && Boolean(orgId),
  });
  const activeKeys = (keys.data ?? []).filter((key) => key.deactivatedAt === null);

  const sign = useMutation({
    mutationFn: () => {
      if (!payload.data) throw new Error('The signing payload has not loaded yet.');
      return releaseApi.sign(releaseId, { keyId, signature: signature.trim(), signedAt: payload.data.signedAt });
    },
    onSuccess: async () => {
      setSignature('');
      onOpenChange(false);
      await Promise.all([onSigned(), qc.invalidateQueries({ queryKey: ['release', releaseId] })]);
      toast({ title: 'Release signed', variant: 'success', description: 'The operator signature was verified and persisted.' });
    },
    onError: (err) => toast({ title: 'Signing failed', variant: 'destructive', description: getErrorMessage(err) }),
  });

  const close = (next: boolean) => {
    if (!next) {
      setSignature('');
      qc.removeQueries({ queryKey: ['release', releaseId, 'signing-payload'] });
    }
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Sign release</DialogTitle>
          <DialogDescription>
            Sign the digest below with your Ed25519 operator key, outside Promptsheon, then paste the base64 signature.
            Private keys never enter Promptsheon.
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[65vh] space-y-4 overflow-y-auto pr-1">
          {payload.isError ? (
            <QueryError message={payload.error} onRetry={() => void payload.refetch()} />
          ) : !payload.data ? (
            <p className="text-sm text-text-muted">Loading what to sign…</p>
          ) : (
            <>
              <dl className="grid gap-2 text-xs sm:grid-cols-2">
                <div>
                  <dt className="uppercase tracking-wider text-text-subtle">Manifest hash</dt>
                  <dd className="mt-0.5 break-all font-mono text-text-default">{payload.data.manifestHash}</dd>
                </div>
                <div>
                  <dt className="uppercase tracking-wider text-text-subtle">Signed at (exact, sent with the signature)</dt>
                  <dd className="mt-0.5 font-mono text-text-default">{payload.data.signedAt}</dd>
                </div>
              </dl>
              <CopyableValue
                label="Message"
                value={payload.data.message}
                display={visibleSigningMessage(payload.data.message)}
              />
              <p className="text-xs text-text-muted">
                The message is the release id, manifest hash and signing time joined by the unit separator U+001F (shown as ␟).
                What is signed is its SHA-256 digest:
              </p>
              <CopyableValue label="Digest to sign (base64)" value={payload.data.digestBase64} />
              <CopyableValue label="Sign with OpenSSL 3" value={opensslSignCommand(payload.data.digestBase64)} />
              <CopyableValue label="Or sign with Node.js" value={nodeSignCommand(payload.data.digestBase64)} />
              <p className="text-xs text-text-muted">
                Both read the private key from <code className="font-mono">{OPERATOR_KEY_FILE}</code> (PKCS#8 PEM) and print the base64 signature.
              </p>
            </>
          )}
          <Field label="Signing key" htmlFor="release-signing-key" required>
            {keys.isError ? (
              <QueryError message={keys.error} onRetry={() => void keys.refetch()} />
            ) : activeKeys.length === 0 && !keys.isPending ? (
              <p className="text-sm text-text-muted">
                No active signing key is registered. An admin adds the public key under{' '}
                <Link href="/app/settings/signing-keys" className="text-brand underline-offset-2 hover:underline">Settings › Signing keys</Link>.
              </p>
            ) : (
              <ThemedSelect
                id="release-signing-key"
                value={keyId || undefined}
                onValueChange={setKeyId}
                placeholder={keys.isPending ? 'Loading keys…' : 'Choose the key you signed with'}
                options={activeKeys.map((key) => ({ value: key.id, label: `${key.label} · ${key.fingerprint.slice(0, 16)}` }))}
                ariaLabel="Signing key"
                triggerClassName="w-full"
              />
            )}
          </Field>
          <Field label="Base64 signature" htmlFor="release-signature" required>
            <textarea
              id="release-signature"
              value={signature}
              onChange={(e) => setSignature(e.target.value)}
              placeholder="Paste the signature the command printed"
              className="min-h-24 w-full rounded-md border border-border-subtle bg-surface-1 px-3 py-2 font-mono text-xs text-text-default outline-none focus:border-brand"
            />
          </Field>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => close(false)}>Cancel</Button>
          <Button
            onClick={() => sign.mutate()}
            disabled={sign.isPending || !payload.data || !keyId || !signature.trim()}
          >
            {sign.isPending ? 'Verifying…' : 'Verify and sign'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
