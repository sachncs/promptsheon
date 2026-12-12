'use client';

import { useParams } from 'next/navigation';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, History, Square } from 'lucide-react';
import { useRequireSession } from '@/hooks/use-session';
import { goalsApi, type GoalDetail, type GoalEvolutionRun } from '@/lib/api';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { StatusPill, type StatusKind } from '@/components/brand/status-pill';
import { HashChip } from '@/components/brand/hash-chip';
import { QueryError } from '@/components/brand/query-error';
import { Button } from '@/components/ui/button';
import { getErrorMessage } from '@/lib/errors';
import { formatUsd } from '@/lib/utils';

/** How often to re-read an evolution that has not ended. */
const EVOLUTION_REFRESH_MS = 3000;

/** States in which an evolution may still spend, so it can be cancelled. */
const UNFINISHED: ReadonlySet<GoalEvolutionRun['state']> = new Set(['queued', 'running', 'paused', 'partially-completed']);

const EVOLUTION_KIND: Record<GoalEvolutionRun['state'], StatusKind> = {
  queued: 'pending',
  running: 'pending',
  paused: 'warning',
  'partially-completed': 'warning',
  completed: 'active',
  failed: 'error',
  cancelled: 'neutral',
  'timed-out': 'error',
};

/** The manifest's newest evolution, with a Cancel button while it may still spend. */
function CurrentEvolution({ hash }: { hash: string }) {
  const queryClient = useQueryClient();
  const evolution = useQuery({
    queryKey: ['goal', hash, 'evolution'],
    queryFn: () => goalsApi.latestEvolution(hash),
    refetchInterval: (query) => (query.state.data && UNFINISHED.has(query.state.data.state) ? EVOLUTION_REFRESH_MS : false),
  });
  const cancel = useMutation({
    mutationFn: (jobId: string) => goalsApi.cancelEvolution(hash, jobId),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ['goal', hash] }),
  });

  if (evolution.isError) return <QueryError message={evolution.error} onRetry={() => void evolution.refetch()} />;
  const run = evolution.data;
  if (!run) return null;

  return (
    <section aria-label="Current evolution">
      <Surface>
        <SurfaceHeader
          title="Current evolution"
          description={`Started ${new Date(run.createdAt).toLocaleString()}${run.startedBy ? ` by ${run.startedBy}` : ''}. The member who started it, or an admin, may cancel it; it stops within about a second.`}
        />
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <StatusPill kind={EVOLUTION_KIND[run.state]} label={run.state} />
          {UNFINISHED.has(run.state) && (
            <Button size="sm" variant="outline" onClick={() => cancel.mutate(run.jobId)} disabled={cancel.isPending}>
              <Square className="mr-1.5 size-3.5" />
              {cancel.isPending ? 'Cancelling…' : 'Cancel evolution'}
            </Button>
          )}
          {run.error && <p className="text-xs text-text-muted">{run.error}</p>}
          {cancel.isError && <p role="alert" className="text-xs text-destructive">{getErrorMessage(cancel.error)}</p>}
        </div>
      </Surface>
    </section>
  );
}

export default function GoalDetailPage() {
  const session = useRequireSession();
  const params = useParams<{ hash: string }>();
  const hash = params?.hash ?? '';

  const goal = useQuery<GoalDetail>({
    queryKey: ['goal', hash],
    queryFn: () => goalsApi.get(hash).then((r) => r.data),
    enabled: Boolean(session && hash),
  });

  if (!session) return null;

  const data = goal.data;

  return (
    <div className="space-y-6">
      <div>
        <Link
          href="/app/goals"
          className="inline-flex items-center gap-1 text-xs text-text-muted hover:text-text-default"
        >
          <ArrowLeft className="h-3 w-3" /> Back to goals
        </Link>
      </div>

      <PageHeader
        eyebrow="Goal"
        title={data ? `Evolution cycle · ${data.iterations} iterations` : 'Goal detail'}
        subtitle="Drill-down into one goal-based evolution run. The path of best score, the iteration history, and the manifests that mattered."
        actions={data?.bestManifestHash ? <HashChip hash={data.bestManifestHash} /> : undefined}
      />

      {hash && <CurrentEvolution hash={hash} />}

      {goal.isError ? (
        <QueryError message={goal.error} onRetry={() => void goal.refetch()} />
      ) : !data ? (
        <Surface>
          <div className="text-sm text-text-muted">
            {goal.isLoading ? 'Loading goal state…' : 'No goal state for this hash.'}
          </div>
        </Surface>
      ) : (
        <>
          <Surface>
            <SurfaceHeader title="Best so far" />
            <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-4">
              <div>
                <dt className="text-xs uppercase tracking-wider text-text-subtle">Best score</dt>
                <dd className="mt-1 font-mono text-text-strong">{(data.bestScore * 100).toFixed(1)}%</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-text-subtle">Iterations</dt>
                <dd className="mt-1 text-text-default">{data.iterations}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-text-subtle">Total cost</dt>
                <dd className="mt-1 font-mono text-text-default">{formatUsd(data.totalCost)}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-text-subtle">Source manifest</dt>
                <dd className="mt-1">
                  <HashChip hash={data.manifestHash} length={16} />
                </dd>
              </div>
            </dl>
          </Surface>

          <Surface padded={false}>
            <SurfaceHeader
              className="px-5 pt-5"
              title="Iteration history"
              description="One row per cycle. Score is the post-execution eval pass rate."
            />
            {data.history.length === 0 ? (
              <div className="px-5 pb-5 text-sm text-text-muted">No iterations yet.</div>
            ) : (
              <ul className="divide-y divide-border-subtle">
                {data.history.map((h) => (
                  <li
                    key={h.iteration}
                    className="flex items-center gap-4 px-5 py-3 text-sm"
                  >
                    <span className="font-mono text-xs text-text-subtle">#{h.iteration}</span>
                    <StatusPill
                      kind={h.score >= 0.7 ? 'active' : 'review'}
                      label={`${(h.score * 100).toFixed(1)}%`}
                    />
                    <span className="text-text-muted">{formatUsd(h.cost)}</span>
                    {h.revised && (
                      <span className="rounded-full bg-brand/10 px-2 py-0.5 text-[10px] uppercase tracking-wider text-brand-highlight">
                        revised
                      </span>
                    )}
                    <span className="ml-auto text-xs text-text-subtle">
                      {new Date(h.timestamp).toLocaleString()}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Surface>

          {data.snapshots.length > 0 && (
            <Surface padded={false}>
              <SurfaceHeader
                className="px-5 pt-5"
                title="Manifest snapshots"
                description="Up to 50 most recent iterations, oldest first."
              />
              <ul className="divide-y divide-border-subtle">
                {data.snapshots.map((s) => (
                  <li key={s.iteration} className="flex items-center gap-3 px-5 py-3 text-sm">
                    <History className="h-3.5 w-3.5 text-text-subtle" aria-hidden="true" />
                    <span className="font-mono text-xs text-text-subtle">#{s.iteration}</span>
                    <HashChip hash={s.manifestHash} length={20} />
                    <span className="ml-auto text-xs text-text-subtle">
                      {(s.score * 100).toFixed(1)}%
                    </span>
                  </li>
                ))}
              </ul>
            </Surface>
          )}
        </>
      )}
    </div>
  );
}
