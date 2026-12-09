'use client';

import { useState } from 'react';
import { z } from 'zod';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, ShieldCheck } from 'lucide-react';
import { signingKeysApi, type SigningKey } from '@/lib/api';
import { useRequireSession } from '@/hooks/use-session';
import { useToast } from '@/components/brand/toast';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { DataTable } from '@/components/brand/data-table';
import { EmptyState } from '@/components/brand/empty-state';
import { Field, FieldGroup } from '@/components/brand/field';
import { ConfirmDialog } from '@/components/brand/confirm-dialog';
import { QueryError } from '@/components/brand/query-error';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { getErrorMessage } from '@/lib/errors';

const UploadKeySchema = z.object({
  label: z.string().trim().min(1, 'label is required').max(120, 'label must be at most 120 characters'),
  publicKeyPem: z
    .string()
    .trim()
    .min(1, 'public key is required')
    .regex(/^-----BEGIN PUBLIC KEY-----[\s\S]+-----END PUBLIC KEY-----$/, 'paste an Ed25519 public key in PEM (SPKI) format'),
});

type UploadKeyValues = z.infer<typeof UploadKeySchema>;

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export default function SigningKeysPage() {
  const session = useRequireSession();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [pendingDeactivation, setPendingDeactivation] = useState<SigningKey | null>(null);
  const orgId = session?.orgId;

  const keys = useQuery({
    queryKey: ['signing-keys', orgId],
    queryFn: () => signingKeysApi.list(orgId!),
    enabled: Boolean(orgId),
  });

  const form = useForm<UploadKeyValues>({
    resolver: zodResolver(UploadKeySchema),
    defaultValues: { label: '', publicKeyPem: '' },
  });

  const upload = useMutation({
    mutationFn: (values: UploadKeyValues) => signingKeysApi.upload(orgId!, values.label, values.publicKeyPem),
    onSuccess: (created) => {
      form.reset();
      void qc.invalidateQueries({ queryKey: ['signing-keys', orgId] });
      toast({ title: 'Signing key added', variant: 'success', description: `${created.label} can now sign releases.` });
    },
    onError: (err) => form.setError('root', { message: getErrorMessage(err, 'The key could not be uploaded. Try again.') }),
  });

  const deactivate = useMutation({
    mutationFn: (key: SigningKey) => signingKeysApi.deactivate(orgId!, key.id),
    onSuccess: (deactivated) => {
      setPendingDeactivation(null);
      void qc.invalidateQueries({ queryKey: ['signing-keys', orgId] });
      toast({ title: 'Signing key deactivated', variant: 'success', description: `${deactivated.label} no longer verifies new signatures.` });
    },
    onError: (err) => {
      setPendingDeactivation(null);
      toast({ title: 'Deactivation failed', variant: 'destructive', description: getErrorMessage(err) });
    },
  });

  if (!session) return null;
  if (keys.isError) {
    return <QueryError message={keys.error} onRetry={() => void keys.refetch()} />;
  }

  const rows = keys.data ?? [];
  const rootError = form.formState.errors.root?.message;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Admin"
        title="Signing keys"
        subtitle="Release signatures are verified against these Ed25519 public keys. Deactivating a key rejects new signatures; history stays valid."
      />

      <Surface padded={false}>
        <SurfaceHeader className="px-5 pt-5" title="Signing keys" description="Deactivated keys can no longer sign, but they still verify the signatures they made." />
        {rows.length > 0 ? (
          <DataTable
            className="rounded-none border-0 border-t border-border-subtle"
            rows={rows}
            rowKey={(r) => r.id}
            columns={[
              { key: 'label', header: 'Label', render: (r) => r.label },
              { key: 'fingerprint', header: 'Fingerprint', render: (r) => <span className="font-mono text-xs break-all">{r.fingerprint}</span> },
              { key: 'createdBy', header: 'Added by', render: (r) => r.createdBy },
              { key: 'createdAt', header: 'Added', render: (r) => formatDate(r.createdAt) },
              {
                key: 'status',
                header: 'Status',
                render: (r) => (r.deactivatedAt === null ? 'Active' : `Deactivated ${formatDate(r.deactivatedAt)}`),
              },
              {
                key: 'actions',
                header: '',
                render: (r) => (r.deactivatedAt === null ? (
                  <Button size="sm" variant="outline" aria-label={`Deactivate ${r.label}`} onClick={() => setPendingDeactivation(r)}>
                    Deactivate
                  </Button>
                ) : null),
              },
            ]}
          />
        ) : keys.isLoading ? (
          <div className="p-5 text-sm text-text-muted">Loading signing keys…</div>
        ) : (
          <EmptyState
            icon={KeyRound}
            title="No signing keys"
            description="Upload a public key below to start verifying signed releases."
            className="m-5 border-0 bg-transparent shadow-none p-12"
          />
        )}
      </Surface>

      <Surface>
        <SurfaceHeader title="Upload a public key" description="Only the public half is stored. Keep the private key with the operator who signs." />
        <form onSubmit={form.handleSubmit((values) => upload.mutate(values))} className="space-y-4">
          <FieldGroup>
            <Field label="Label" htmlFor="signing-key-label" error={form.formState.errors.label?.message} required>
              <Input id="signing-key-label" {...form.register('label')} placeholder="release-signer-2026" autoComplete="off" />
            </Field>
            <Field label="Public key (PEM)" htmlFor="signing-key-pem" error={form.formState.errors.publicKeyPem?.message} required>
              <Textarea
                id="signing-key-pem"
                {...form.register('publicKeyPem')}
                rows={6}
                className="font-mono text-xs"
                placeholder={'-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----'}
              />
            </Field>
          </FieldGroup>
          {rootError && (
            <p className="text-xs text-destructive" role="alert">
              {rootError}
            </p>
          )}
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs text-text-subtle">
              <ShieldCheck className="size-3.5" />
              <span>The server rejects keys it cannot parse.</span>
            </div>
            <Button type="submit" disabled={upload.isPending}>
              {upload.isPending ? 'Uploading…' : 'Upload key'}
            </Button>
          </div>
        </form>
      </Surface>

      <ConfirmDialog
        open={pendingDeactivation !== null}
        onOpenChange={(open) => {
          if (!open && !deactivate.isPending) setPendingDeactivation(null);
        }}
        title="Deactivate signing key?"
        description={
          pendingDeactivation
            ? `${pendingDeactivation.label} will stop verifying new release signatures. Existing signatures remain valid. This cannot be undone from the UI.`
            : ''
        }
        confirmLabel="Deactivate key"
        pending={deactivate.isPending}
        onConfirm={() => {
          if (pendingDeactivation) deactivate.mutate(pendingDeactivation);
        }}
      />
    </div>
  );
}
