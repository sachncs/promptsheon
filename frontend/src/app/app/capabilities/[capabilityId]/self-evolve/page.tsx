'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, DollarSign, Play, RefreshCw, Square, TrendingUp } from 'lucide-react';
import { selfEvolveApi, type SelfEvolveCycle, type SelfEvolveState } from '@/lib/api';
import { useRequireSession } from '@/hooks/use-session';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { StatCard } from '@/components/brand/stat-card';
import { StatusPill, type StatusKind } from '@/components/brand/status-pill';
import { EmptyState } from '@/components/brand/empty-state';
import { Button } from '@/components/ui/button';
import { QueryError } from '@/components/brand/query-error';
import { getErrorMessage } from '@/lib/errors';
import { formatUsd } from '@/lib/utils';

const STATUS_KIND: Record<SelfEvolveState['status'], StatusKind> = {
  idle: 'neutral',
  running: 'pending',
  healthy: 'active',
  proposed: 'review',
  no_improvement: 'warning',
  failed: 'error',
  cancelled: 'neutral',
};

const STATUS_LABEL: Record<SelfEvolveState['status'], string> = {
  idle: 'No cycles yet',
  running: 'Running',
  healthy: 'Release meets the minimum score',
  proposed: 'Revision proposed for review',
  no_improvement: 'No revision beat the release',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

const TRIGGER_LABEL: Record<SelfEvolveCycle['trigger'], string> = {
  manual: 'Manual',
  regression: 'Live score regression',
  schedule: 'Schedule',
  observer: 'Failures the observer mined',
};

/** Refresh quickly while a cycle runs, slowly otherwise. */
const RUNNING_REFRESH_MS = 3000;
const IDLE_REFRESH_MS = 15000;

function formatScore(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : value.toFixed(3);
}

function formatTime(epochMs: number | null): string {
  return epochMs === null ? '—' : new Date(epochMs).toLocaleString();
}

/** Why the Run button is unavailable right now, or null when a cycle may start. */
function runBlocker(state: SelfEvolveState, now: number): string | null {
  if (!state.enabled) {
    return 'Self-evolve is off. Enable it in the capability settings; the server also needs PROMPTSHEON_SELF_EVOLVE_ENABLED=true.';
  }
  if (state.status === 'running') return 'A cycle is running.';
  if (state.nextEligibleAt !== undefined && state.nextEligibleAt > now) {
    return `Cooling down until ${new Date(state.nextEligibleAt).toLocaleTimeString()}.`;
  }
  return null;
}

export default function SelfEvolvePage() {
  const session = useRequireSession();
  const params = useParams<{ capabilityId: string }>();
  const capabilityId = params.capabilityId;
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);

  const state = useQuery({
    queryKey: ['self-evolve', capabilityId],
    queryFn: () => selfEvolveApi.getState(capabilityId).then((r) => r.data),
    enabled: Boolean(capabilityId) && Boolean(session),
    refetchInterval: (query) => (query.state.data?.status === 'running' ? RUNNING_REFRESH_MS : IDLE_REFRESH_MS),
  });

  const cycles = useQuery({
    queryKey: ['self-evolve', capabilityId, 'cycles'],
    queryFn: () => selfEvolveApi.listCycles(capabilityId).then((r) => r.data),
    enabled: Boolean(capabilityId) && Boolean(session),
    refetchInterval: state.data?.status === 'running' ? RUNNING_REFRESH_MS : IDLE_REFRESH_MS,
  });

  const runCycle = useMutation({
    mutationFn: () => selfEvolveApi.runCycle(capabilityId),
    onSuccess: () => {
      setError(null);
      void qc.invalidateQueries({ queryKey: ['self-evolve', capabilityId] });
    },
    // The server explains every refusal: disabled, cooldown, running, revision limit, no active release.
    onError: (err) => setError(getErrorMessage(err)),
  });

  const cancelCycle = useMutation({
    mutationFn: (cycleId: string) => selfEvolveApi.cancelCycle(capabilityId, cycleId),
    onSuccess: () => setError(null),
    // Only the member who started the cycle, or an admin, may cancel it; the server says so otherwise.
    onError: (err) => setError(getErrorMessage(err)),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['self-evolve', capabilityId] }),
  });

  if (!session) return null;

  const s = state.data;
  // Judge the cooldown at the last refresh; the periodic refetch re-enables Run once it has passed.
  const blocker = s ? runBlocker(s, state.dataUpdatedAt) : null;
  const last = s?.lastCycle;
  const cancelling = cancelCycle.isPending || (last?.cancelRequestedBy ?? null) !== null;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Self-evolve"
        title="Self-evolution loop"
        subtitle="Measures the active release against the capability's dataset and minimum score. When it falls short, revises the weakest node and files the revision as a mutation proposal; nothing goes live without evaluation and approval."
        actions={
          <Button onClick={() => runCycle.mutate()} disabled={!s || runCycle.isPending || blocker !== null} title={blocker ?? undefined}>
            <Play className="mr-1.5 size-3.5" />
            {runCycle.isPending ? 'Starting…' : 'Run cycle'}
          </Button>
        }
      />

      {state.isError ? (
        <QueryError message={state.error} onRetry={() => void state.refetch()} />
      ) : !s ? (
        state.isLoading ? (
          <Surface>
            <div className="text-sm text-text-muted">Loading self-evolve state…</div>
          </Surface>
        ) : (
          <EmptyState
            icon={Activity}
            title="Capability not found"
            description={`No capability ${capabilityId.slice(0, 16)} in this organization.`}
            className="border-0 bg-transparent p-12"
          />
        )
      ) : (
        <>
          <div className="grid gap-4 md:grid-cols-4">
            <StatCard label="Cycles" value={String(s.cycleCount)} hint="finished cycles, any outcome" icon={RefreshCw} />
            <StatCard label="Release score" value={formatScore(s.lastEvalScore)} hint="measured by the latest cycle" icon={TrendingUp} />
            <StatCard label="Candidate score" value={formatScore(last?.candidateScore)} hint="best revision in the latest cycle" icon={Activity} />
            <StatCard label="Last cycle cost" value={last ? formatUsd(last.costUsd) : '—'} hint="executions, judging and revising" icon={DollarSign} />
          </div>

          <Surface>
            <SurfaceHeader title="Current state" />
            <div className="space-y-2 text-sm">
              <div className="flex flex-wrap items-center gap-3">
                <StatusPill kind={STATUS_KIND[s.status]} label={STATUS_LABEL[s.status]} />
                {last && (
                  <span className="text-xs text-text-muted">
                    Triggered by {TRIGGER_LABEL[last.trigger].toLowerCase()} · {formatTime(last.startedAt)}
                  </span>
                )}
                {last?.status === 'running' && (
                  <Button size="sm" variant="outline" onClick={() => cancelCycle.mutate(last.id)} disabled={cancelling}>
                    <Square className="mr-1.5 size-3.5" />
                    {cancelling ? 'Cancelling…' : 'Cancel cycle'}
                  </Button>
                )}
              </div>
              {blocker && <p className="text-xs text-text-muted">{blocker}</p>}
              {s.lastError && <p role="alert" className="text-xs text-destructive">{s.lastError}</p>}
              {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
              {s.lastProposalId && (
                <p className="text-xs">
                  Revision <code className="rounded bg-surface-2 px-1">{s.lastRevisionHash?.slice(0, 12)}</code> awaits an independent
                  evaluation and approval in <Link className="underline" href="/app/mutation-proposals">mutation proposals</Link>.
                </p>
              )}
            </div>
          </Surface>

          <Surface>
            <SurfaceHeader title="History" />
            {cycles.isError ? (
              <QueryError message={cycles.error} onRetry={() => void cycles.refetch()} />
            ) : !cycles.data || cycles.data.length === 0 ? (
              <div className="text-sm text-text-muted">No cycles yet.</div>
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="text-text-subtle">
                  <tr>
                    <th className="py-1.5 font-medium">Started</th>
                    <th className="py-1.5 font-medium">Trigger</th>
                    <th className="py-1.5 font-medium">Outcome</th>
                    <th className="py-1.5 font-medium">Release score</th>
                    <th className="py-1.5 font-medium">Candidate score</th>
                    <th className="py-1.5 font-medium">Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {cycles.data.map((cycle) => (
                    <tr key={cycle.id} className="border-t border-border" title={cycle.error ?? undefined}>
                      <td className="py-1.5">{formatTime(cycle.startedAt)}</td>
                      <td className="py-1.5">{TRIGGER_LABEL[cycle.trigger]}</td>
                      <td className="py-1.5">
                        <StatusPill kind={STATUS_KIND[cycle.status]} label={STATUS_LABEL[cycle.status]} />
                      </td>
                      <td className="py-1.5">{formatScore(cycle.baselineScore)}</td>
                      <td className="py-1.5">{formatScore(cycle.candidateScore)}</td>
                      <td className="py-1.5">{formatUsd(cycle.costUsd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Surface>

          <Surface>
            <div className="text-xs text-text-subtle">
              Cycles also start on their own when the day&apos;s live judge scores of the active release fall below the minimum score
              (requires <code className="rounded bg-surface-2 px-1">PROMPTSHEON_AUTO_EVAL_SAMPLE_RATE</code> above zero), and from
              self-evolve schedules. Each cycle is capped by{' '}
              <code className="rounded bg-surface-2 px-1">PROMPTSHEON_SELF_EVOLVE_CYCLE_BUDGET_USD</code> and the capability cooldown.
            </div>
          </Surface>
        </>
      )}
    </div>
  );
}
