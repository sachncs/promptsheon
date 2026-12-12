'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, Plus, Trash2 } from 'lucide-react';
import { alertApi, type AlertRule } from '@/lib/api';
import { useRequireSession } from '@/hooks/use-session';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { DataTable } from '@/components/brand/data-table';
import { EmptyState } from '@/components/brand/empty-state';
import { ThemedSelect } from '@/components/brand/themed-select';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { AlertRuleType } from '@promptsheon/shared';
import { Badge } from '@/components/ui/badge';
import { QueryError } from '@/components/brand/query-error';

/** Every rule type the server evaluates, with what its threshold means and a sensible starting value. */
const TYPE_OPTIONS = [
  { value: 'eval-regression', label: 'Eval regression', threshold: '0.85', hint: 'Fires when a canary or active release scores below this on its newest evaluation (0–1).' },
  { value: 'canary-drift', label: 'Canary drift', threshold: '0.1', hint: 'Fires when a canary scores more than this below the active release it would replace.' },
  { value: 'error-rate', label: 'Error rate', threshold: '0.2', hint: 'Fires when more than this share of runs (0–1) failed within the window.' },
  { value: 'latency', label: 'Latency', threshold: '30000', hint: 'Fires when the p95 run duration within the window exceeds this many milliseconds.' },
  { value: 'queue-age', label: 'Queue age', threshold: '60', hint: 'Fires when a job due to start has waited longer than this many seconds. The window is not used.' },
  { value: 'spend-burn', label: 'Spend burn', threshold: '5', hint: 'Fires when model spend within the window exceeds this many US dollars.' },
  { value: 'watchdog-trip', label: 'Watchdog trips', threshold: '0', hint: 'Fires when a watchdog stopped part of more than this many runs within the window.' },
  { value: 'context-loss', label: 'Context loss', threshold: '0', hint: 'Fires when nodes lost context, retried or had tool output cut more than this many times within the window.' },
  { value: 'approval-window', label: 'Approval window', threshold: '0', hint: 'Fires when a release has waited in review for longer than the window. The threshold is not used.' },
] as const satisfies ReadonlyArray<{ value: AlertRuleType; label: string; threshold: string; hint: string }>;

type RuleType = typeof TYPE_OPTIONS[number]['value'];

const SEVERITY_OPTIONS = ['info', 'warning', 'critical'] as const;

export default function AlertRulesPage() {
  const session = useRequireSession();
  const qc = useQueryClient();

  const rules = useQuery({
    queryKey: ['alert-rules'],
    queryFn: () => alertApi.listRules().then((r) => r.data),
  });
  const rows: AlertRule[] = rules.data ?? [];

  const [name, setName] = useState('');
  const [type, setType] = useState<RuleType>('eval-regression');
  const selected = TYPE_OPTIONS.find((option) => option.value === type) ?? TYPE_OPTIONS[0];
  const [severity, setSeverity] = useState<typeof SEVERITY_OPTIONS[number]>('warning');
  const [threshold, setThreshold] = useState('0.85');
  const [window, setWindow] = useState('120');

  const create = useMutation({
    mutationFn: () => {
      const payload: { name: string; type: string; severity: string; threshold?: number; window?: number } = {
        name,
        type,
        severity,
      };
      const t = Number(threshold);
      if (!Number.isNaN(t)) payload.threshold = t;
      const w = Number(window);
      if (!Number.isNaN(w)) payload.window = w;
      return alertApi.createRule(payload);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['alert-rules'] });
      setName('');
      setThreshold(selected.threshold);
      setWindow('120');
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) => alertApi.deleteRule(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['alert-rules'] }),
  });

  if (!session) return null;
  if (rules.isError) return <QueryError message={rules.error} onRetry={() => void rules.refetch()} />;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Release"
        title="Alert rules"
        subtitle="Define when alerts fire: eval regressions, canary drift, error rate, latency, spend, watchdog trips and approval-window breaches."
      />

      <Surface>
        <SurfaceHeader title="New rule" description="Rules are checked every minute. A rule raises one alert while its condition holds and resolves it when the condition clears." />
        <div className="grid gap-3 sm:grid-cols-5">
          <div className="sm:col-span-2">
            <label htmlFor="alert-rule-name" className="text-xs uppercase tracking-wider text-text-subtle">Name</label>
            <Input
              id="alert-rule-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="eval-score-drop"
              className="mt-2 font-mono"
            />
          </div>
          <div>
            <label htmlFor="alert-rule-type" className="text-xs uppercase tracking-wider text-text-subtle">Type</label>
            <div className="mt-2">
              <ThemedSelect
                id="alert-rule-type"
                value={type}
                onValueChange={(v) => {
                  const option = TYPE_OPTIONS.find((candidate) => candidate.value === v);
                  if (!option) return;
                  setType(option.value);
                  setThreshold(option.threshold);
                }}
                options={TYPE_OPTIONS.map((t) => ({ value: t.value, label: t.label }))}
                ariaLabel="Alert type"
                triggerClassName="w-full"
              />
            </div>
          </div>
          <div>
            <label htmlFor="alert-rule-severity" className="text-xs uppercase tracking-wider text-text-subtle">Severity</label>
            <div className="mt-2">
              <ThemedSelect
                id="alert-rule-severity"
                value={severity}
                onValueChange={(v) => setSeverity(v as typeof SEVERITY_OPTIONS[number])}
                options={SEVERITY_OPTIONS.map((s) => ({ value: s, label: s }))}
                ariaLabel="Severity"
                triggerClassName="w-full"
              />
            </div>
          </div>
          <div>
            <label htmlFor="alert-rule-threshold" className="text-xs uppercase tracking-wider text-text-subtle">Threshold</label>
            <Input
              id="alert-rule-threshold"
              value={threshold}
              onChange={(e) => setThreshold(e.target.value)}
              className="mt-2 font-mono"
            />
          </div>
        </div>
        <div className="mt-3 grid gap-3 sm:grid-cols-5">
          <div>
            <label htmlFor="alert-rule-window" className="text-xs uppercase tracking-wider text-text-subtle">Window (s)</label>
            <Input
              id="alert-rule-window"
              value={window}
              onChange={(e) => setWindow(e.target.value)}
              className="mt-2 font-mono"
            />
          </div>
          <p className="col-span-3 self-end text-xs text-text-muted" data-testid="rule-type-hint">{selected.hint}</p>
          <div className="flex items-end justify-end">
            <Button onClick={() => create.mutate()} disabled={!name || create.isPending}>
              <Plus className="mr-1.5 size-3.5" />
              {create.isPending ? 'Creating…' : 'Create rule'}
            </Button>
          </div>
        </div>
        {create.isError && (
          <div className="mt-3 text-xs text-destructive">{(create.error as Error).message}</div>
        )}
      </Surface>

      <Surface padded={false}>
        <SurfaceHeader className="px-5 pt-5" title="Configured rules" description={`${rows.length} rule(s)`} />
        {rows.length === 0 ? (
          <EmptyState
            icon={Bell}
            title="No alert rules yet"
            description="Define a rule — for example, fail release activation when eval score drops below 0.85 for two consecutive runs."
            className="m-5 border-0 bg-transparent shadow-none p-12"
          />
        ) : (
          <DataTable
            className="rounded-none border-0 border-t border-border-subtle"
            rows={rows}
            rowKey={(r) => r.id}
            columns={[
              { key: 'name', header: 'Name', render: (r) => <code className="font-mono text-xs">{r.name ?? '—'}</code> },
              { key: 'type', header: 'Type', render: (r) => <Badge>{r.type ?? '—'}</Badge> },
              { key: 'severity', header: 'Severity', render: (r) => <Badge>{r.severity ?? '—'}</Badge> },
              {
                key: 'threshold',
                header: 'Threshold',
                render: (r) => r.threshold !== undefined ? <span className="font-mono text-xs">{r.threshold}</span> : '—',
              },
              {
                key: 'window',
                header: 'Window',
                render: (r) => r.window !== undefined ? `${r.window}s` : '—',
              },
              {
                key: 'created',
                header: 'Created',
                render: (r) => r.createdAt ? new Date(r.createdAt).toLocaleDateString() : '—',
              },
              {
                key: 'actions',
                header: '',
                render: (r) => (
                  <Button size="sm" variant="outline" onClick={() => remove.mutate(r.id)}>
                    <Trash2 className="mr-1 size-3" />
                    Delete
                  </Button>
                ),
              },
            ]}
          />
        )}
      </Surface>
    </div>
  );
}
