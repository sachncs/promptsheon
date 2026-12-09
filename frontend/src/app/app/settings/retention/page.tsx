'use client';

import { useState } from 'react';
import { z } from 'zod';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { retentionApi, type RetentionSweepResult } from '@/lib/api';
import { useRequireSession } from '@/hooks/use-session';
import { useToast } from '@/components/brand/toast';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { DataTable } from '@/components/brand/data-table';
import { Field } from '@/components/brand/field';
import { ConfirmDialog } from '@/components/brand/confirm-dialog';
import { QueryError } from '@/components/brand/query-error';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { getErrorMessage } from '@/lib/errors';

const MIN_RETENTION_DAYS = 1;
const MAX_RETENTION_DAYS = 3650;

const RetentionFormSchema = z.object({
  days: z.coerce
    .number({ message: 'enter a whole number of days' })
    .int('enter a whole number of days')
    .min(MIN_RETENTION_DAYS, `must be at least ${MIN_RETENTION_DAYS} day`)
    .max(MAX_RETENTION_DAYS, `must be at most ${MAX_RETENTION_DAYS} days`),
});

type RetentionFormInput = z.input<typeof RetentionFormSchema>;
type RetentionFormOutput = z.output<typeof RetentionFormSchema>;

export default function RetentionPage() {
  const session = useRequireSession();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [confirmingSweep, setConfirmingSweep] = useState(false);
  const [sweepResult, setSweepResult] = useState<RetentionSweepResult | null>(null);
  const orgId = session?.orgId;

  const retention = useQuery({
    queryKey: ['retention', orgId],
    queryFn: () => retentionApi.get(orgId!),
    enabled: Boolean(orgId),
  });

  const form = useForm<RetentionFormInput, unknown, RetentionFormOutput>({
    resolver: zodResolver(RetentionFormSchema),
    values: { days: retention.data?.retentionDays ?? '' },
  });

  const save = useMutation({
    mutationFn: (values: RetentionFormOutput) => retentionApi.set(orgId!, values.days),
    onSuccess: (updated) => {
      qc.setQueryData(['retention', orgId], updated);
      toast({ title: 'Retention updated', variant: 'success', description: `Data older than ${updated.retentionDays} days is eligible for sweeping.` });
    },
    onError: (err) => form.setError('root', { message: getErrorMessage(err, 'The retention period could not be saved. Try again.') }),
  });

  const sweep = useMutation({
    mutationFn: () => retentionApi.sweep(orgId!),
    onSuccess: (result) => {
      setConfirmingSweep(false);
      setSweepResult(result);
      const total = result.swept.reduce((sum, entry) => sum + entry.deletedRows, 0);
      toast({ title: 'Sweep complete', variant: 'success', description: `${total} rows deleted.` });
    },
    onError: (err) => {
      setConfirmingSweep(false);
      toast({ title: 'Sweep failed', variant: 'destructive', description: getErrorMessage(err) });
    },
  });

  if (!session) return null;
  if (retention.isError) {
    return <QueryError message={retention.error} onRetry={() => void retention.refetch()} />;
  }

  const rootError = form.formState.errors.root?.message;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Admin"
        title="Data retention"
        subtitle="How long this organisation keeps execution and trace data before the sweeper deletes it."
      />

      <Surface>
        <SurfaceHeader title="Retention period" description={`Between ${MIN_RETENTION_DAYS} and ${MAX_RETENTION_DAYS} days. The scheduled sweeper uses this value.`} />
        <form onSubmit={form.handleSubmit((values) => save.mutate(values))} className="space-y-4">
          <Field label="Retention (days)" htmlFor="retention-days" error={form.formState.errors.days?.message} required>
            <Input
              id="retention-days"
              type="number"
              min={MIN_RETENTION_DAYS}
              max={MAX_RETENTION_DAYS}
              step={1}
              disabled={retention.isLoading}
              {...form.register('days')}
              className="max-w-40"
            />
          </Field>
          {rootError && (
            <p className="text-xs text-destructive" role="alert">
              {rootError}
            </p>
          )}
          <Button type="submit" disabled={save.isPending || retention.isLoading}>
            {save.isPending ? 'Saving…' : 'Save retention'}
          </Button>
        </form>
      </Surface>

      <Surface padded={false}>
        <div className="flex items-center justify-between border-b border-border-subtle px-5 py-4">
          <SurfaceHeader
            title="Run a sweep now"
            description="Permanently deletes rows older than the retention period. The audit chain is never swept."
            className="mb-0 border-0"
          />
          <Button variant="destructive" onClick={() => setConfirmingSweep(true)} disabled={sweep.isPending || retention.isLoading}>
            <Trash2 className="mr-1.5 size-3.5" />
            Run sweep
          </Button>
        </div>
        {sweepResult ? (
          <DataTable
            className="rounded-none border-0"
            rows={sweepResult.swept}
            rowKey={(r) => r.table}
            columns={[
              { key: 'table', header: 'Table', render: (r) => <code className="font-mono text-xs">{r.table}</code> },
              { key: 'deletedRows', header: 'Rows deleted', render: (r) => r.deletedRows },
              { key: 'cutoff', header: 'Cutoff', render: (r) => new Date(r.cutoff).toLocaleString() },
            ]}
            empty={<div className="p-5 text-sm text-text-muted">Nothing to sweep: no table is subject to retention.</div>}
          />
        ) : (
          <div className="p-5 text-sm text-text-muted">No sweep has been run in this session.</div>
        )}
      </Surface>

      <ConfirmDialog
        open={confirmingSweep}
        onOpenChange={(open) => {
          if (!sweep.isPending) setConfirmingSweep(open);
        }}
        title="Run retention sweep?"
        description={`Rows older than ${retention.data?.retentionDays ?? 'the configured number of'} days will be permanently deleted. This cannot be undone.`}
        confirmLabel="Delete old data"
        pending={sweep.isPending}
        onConfirm={() => sweep.mutate()}
      />
    </div>
  );
}
