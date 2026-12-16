'use client';

import { useQuery } from '@tanstack/react-query';
import { Activity } from 'lucide-react';
import Link from 'next/link';
import { useMemo } from 'react';
import { useRequireSession } from '@/hooks/use-session';
import { costApi, type CostRollup } from '@/lib/api';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { StatCard } from '@/components/brand/stat-card';
import { DataTable } from '@/components/brand/data-table';
import { EmptyState } from '@/components/brand/empty-state';
import { BarChart } from '@/components/brand/bar-chart';
import { QueryError } from '@/components/brand/query-error';
import { formatUsd } from '@/lib/utils';

/** Days of spend the page reports. */
const WINDOW_DAYS = 30;
/** Bars shown in "Spend by capability". */
const TOP_BILLED = 8;

const microsToUsd = (micros: number) => formatUsd(micros / 1_000_000);

/**
 * What a row's spend was billed to, as a person reads it: the capability's
 * name, or the label of a platform agent (intent drafting, evaluation
 * judging, ...) whose calls belong to no capability.
 */
function billedTo(row: Pick<CostRollup, 'capabilityId' | 'capabilityName'>): string {
  return row.capabilityName ?? row.capabilityId;
}

export default function CostPage() {
  const session = useRequireSession();
  // Spend is booked per organization: query the session's organization, never a workspace.
  const orgId = session?.orgId;
  const costs = useQuery({
    queryKey: ['cost', orgId],
    queryFn: () => costApi.forOrg(orgId!, WINDOW_DAYS).then((r) => r.data),
    enabled: Boolean(orgId),
  });

  const rows = useMemo(() => costs.data ?? [], [costs.data]);
  const newestFirst = useMemo(() => [...rows].sort((a, b) => b.day.localeCompare(a.day) || b.costMicros - a.costMicros), [rows]);
  const totalMicros = rows.reduce((acc, r) => acc + r.costMicros, 0);
  const totalCalls = rows.reduce((acc, r) => acc + r.calls, 0);
  const billedCount = new Set(rows.map((r) => r.capabilityId)).size;

  const byCapability = useMemo(() => {
    const acc = new Map<string, { label: string; value: number }>();
    for (const r of rows) {
      const entry = acc.get(r.capabilityId) ?? { label: billedTo(r), value: 0 };
      entry.value += r.costMicros;
      acc.set(r.capabilityId, entry);
    }
    return [...acc.values()].sort((a, b) => b.value - a.value).slice(0, TOP_BILLED);
  }, [rows]);

  const byDay = useMemo(() => {
    const acc = new Map<string, number>();
    for (const r of rows) acc.set(r.day, (acc.get(r.day) ?? 0) + r.costMicros);
    return [...acc.entries()]
      .map(([day, cost]) => ({ label: day, value: cost }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [rows]);

  if (!session) return null;
  if (costs.isError) return <QueryError message={costs.error} onRetry={() => void costs.refetch()} />;

  const header = (
    <PageHeader
      eyebrow="Admin"
      title="Cost & analytics"
      subtitle={`Model spend booked in the last ${WINDOW_DAYS} days, per capability and per day (UTC). It is the spend the cost caps and spend alerts count, including platform work such as drafting intents and judging evaluations.`}
    />
  );

  if (costs.isPending) {
    return (
      <div className="space-y-6" aria-busy="true">
        {header}
        <div className="grid gap-4 md:grid-cols-3">
          {Array.from({ length: 3 }, (_, i) => <div key={i} className="h-28 animate-pulse rounded-xl border border-border-subtle bg-surface-1" />)}
        </div>
        <Surface className="h-72 animate-pulse bg-surface-2/40"><span className="sr-only">Loading spend</span></Surface>
      </div>
    );
  }

  const noSpend = (
    <EmptyState
      icon={Activity}
      title={`No model spend in the last ${WINDOW_DAYS} days`}
      description="Spend appears here as soon as a run, an evaluation or an agent build calls a model."
      className="border-0 bg-transparent p-8"
    />
  );

  return (
    <div className="space-y-6">
      {header}
      <div className="grid gap-4 md:grid-cols-3">
        <StatCard label="Total spend" value={microsToUsd(totalMicros)} hint={`last ${WINDOW_DAYS} days`} icon={Activity} />
        <StatCard label="Model calls" value={String(totalCalls)} hint={`last ${WINDOW_DAYS} days`} />
        <StatCard label="Billed to" value={String(billedCount)} hint="capabilities and platform agents" />
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <Surface>
          <SurfaceHeader title="Spend by capability" description={`Highest spend over the last ${WINDOW_DAYS} days`} />
          {byCapability.length === 0 ? noSpend : <BarChart data={byCapability} format={microsToUsd} />}
        </Surface>
        <Surface>
          <SurfaceHeader title="Spend by day" description="Daily totals across all capabilities" />
          {byDay.length === 0 ? noSpend : <BarChart data={byDay} format={microsToUsd} />}
        </Surface>
      </div>

      <Surface padded={false}>
        <SurfaceHeader className="px-5 pt-5" title="Spend per capability and day" description="Newest day first" />
        {rows.length === 0 ? (
          <div className="m-5">{noSpend}</div>
        ) : (
          <DataTable
            className="rounded-none border-0 border-t border-border-subtle"
            rows={newestFirst}
            rowKey={(r) => `${r.capabilityId}-${r.day}`}
            columns={[
              { key: 'day', header: 'Day', render: (r) => r.day },
              {
                key: 'billed',
                header: 'Billed to',
                render: (r) => r.capabilityName === null
                  // A platform agent's label, or the id of a capability removed since.
                  ? <span className="font-mono text-xs">{r.capabilityId}</span>
                  : <Link className="text-text-strong underline-offset-4 hover:underline" href={`/app/capabilities/${encodeURIComponent(r.capabilityId)}`}>{r.capabilityName}</Link>,
              },
              { key: 'calls', header: 'Model calls', render: (r) => r.calls },
              { key: 'cost', header: 'Spend', render: (r) => microsToUsd(r.costMicros) },
            ]}
          />
        )}
      </Surface>
    </div>
  );
}
