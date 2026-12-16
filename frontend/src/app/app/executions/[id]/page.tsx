'use client';

import { useEffect, useRef } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Play, ArrowLeft, Clock, DollarSign, Hash, Activity, RotateCcw } from 'lucide-react';
import { executionApi, runContextApi, versionApi } from '@/lib/api';
import { capabilitySectionHref } from '@/lib/capability-sections';
import { isJobActive, JOB_POLL_MS, manifestRunApi, replayRunApi, type ReplayRun } from '@/lib/background-runs-api';
import { BackgroundJobStatus } from '@/components/brand/background-job';
import { getErrorMessage } from '@/lib/errors';
import { useRequireSession } from '@/hooks/use-session';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { StatCard } from '@/components/brand/stat-card';
import { HashChip } from '@/components/brand/hash-chip';
import { StatusPill, statusKindOf } from '@/components/brand/status-pill';
import { EmptyState } from '@/components/brand/empty-state';
import { Button } from '@/components/ui/button';
import { QueryError } from '@/components/brand/query-error';
import { formatUsd } from '@/lib/utils';

export default function ExecutionDetailPage() {
  const session = useRequireSession();
  const params = useParams<{ id: string }>();
  const id = params.id;
  const router = useRouter();
  const queryClient = useQueryClient();

  const detail = useQuery({
    queryKey: ['execution', id],
    queryFn: () => executionApi.get(id).then((r) => r.data),
    enabled: Boolean(id),
    retry: false,
  });

  // The run's trace and capability are found through what it recorded, so the page links to both.
  const context = useQuery({
    queryKey: ['execution', id, 'context'],
    queryFn: () => runContextApi.get(id),
    enabled: Boolean(session && id && detail.data),
    retry: false,
  });
  const capabilityVersionId = detail.data?.capabilityVersionId ?? null;
  const version = useQuery({
    queryKey: ['capability-version', capabilityVersionId],
    queryFn: () => versionApi.get(capabilityVersionId ?? '').then((r) => r.data),
    enabled: Boolean(session && capabilityVersionId),
    retry: false,
  });
  const traceRunId = context.data?.traceRunId ?? null;
  const capabilityId = version.data?.capabilityId ?? null;

  // A replay is a server-side run: it goes on if the page is left, and a reopened page picks the newest one up.
  const replayKey = ['execution', id, 'replay'] as const;
  const canReplayQuery = detail.data?.replayOf === null;
  const replay = useQuery({
    queryKey: replayKey,
    queryFn: () => replayRunApi.latest(id),
    enabled: Boolean(id) && canReplayQuery,
    refetchInterval: (query) => (isJobActive(query.state.data?.run) ? JOB_POLL_MS : false),
  });
  const latestReplay = replay.data ?? null;
  const replaying = isJobActive(latestReplay?.run);
  const replayMutation = useMutation({
    mutationFn: () => replayRunApi.start(id),
    onSuccess: (started) => {
      startedHere.current = started.run.executionId;
      queryClient.setQueryData(replayKey, started);
    },
  });
  const cancelReplay = useMutation({
    mutationFn: (runId: string) => manifestRunApi.cancel(runId),
    onSettled: () => queryClient.invalidateQueries({ queryKey: replayKey }),
  });
  // A replay started on this page opens the new execution when it ends, as the replay used to.
  const startedHere = useRef<string | null>(null);
  const replayId = latestReplay?.result?.replayExecutionId ?? null;
  useEffect(() => {
    if (!replayId || startedHere.current !== latestReplay?.run.executionId) return;
    startedHere.current = null;
    void queryClient.invalidateQueries({ queryKey: ['execution', id] });
    router.push(`/app/executions/${replayId}`);
  }, [replayId, latestReplay, id, queryClient, router]);

  if (!session) return null;

  const data = detail.data;
  const isError = detail.isError;
  const canReplay = data?.replayOf === null;
  const inputs = data ? parseJson(data.inputs) : null;
  const outputs = data ? parseJson(data.outputs) : null;
  const status = data ? (data.error ? 'error' : 'completed') : undefined;

  return (
    <div className="space-y-6">
      <div>
        {capabilityId ? (
          <Link href={capabilitySectionHref(capabilityId, 'executions')} className="inline-flex items-center gap-1 text-xs text-text-muted hover:text-text-default">
            <ArrowLeft className="size-3" /> Back to the capability&apos;s runs
          </Link>
        ) : (
          <Link href="/app/traces" className="inline-flex items-center gap-1 text-xs text-text-muted hover:text-text-default">
            <ArrowLeft className="size-3" /> Back to traces
          </Link>
        )}
      </div>

      <PageHeader
        eyebrow="Execution"
        title={`Execution ${id.slice(0, 12)}…`}
        subtitle={
          data?.replayOf
            ? `Replay of execution ${data.replayOf.slice(0, 12)}… — same model, environment, and inputs.`
            : 'A single invocation of a capability. Inputs, outputs, and trace.'
        }
        actions={
          <div className="flex items-center gap-2">
            {data?.inputHash ? <HashChip hash={data.inputHash} /> : null}
            {data ? (
              <Button asChild variant="outline" size="sm">
                <Link href={`/app/executions/${encodeURIComponent(id)}/context`}>What it received</Link>
              </Button>
            ) : null}
            {traceRunId ? (
              <Button asChild variant="outline" size="sm">
                <Link href={`/app/traces/${encodeURIComponent(traceRunId)}`}>Open trace</Link>
              </Button>
            ) : null}
            {capabilityId ? (
              <Button asChild variant="outline" size="sm">
                <Link href={capabilitySectionHref(capabilityId, '')}>Open capability</Link>
              </Button>
            ) : null}
            {canReplay ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={replayMutation.isPending || replaying || !data?.id}
                onClick={() => replayMutation.mutate()}
              >
                <RotateCcw className="size-3.5" />
                {replayMutation.isPending || replaying ? 'Replaying…' : 'Replay'}
              </Button>
            ) : null}
          </div>
        }
      />

      {replayMutation.isError ? <p role="alert" className="text-sm text-destructive">Could not start the replay: {getErrorMessage(replayMutation.error)}</p> : null}
      {latestReplay ? (
        <ReplayStatus
          replay={latestReplay}
          cancelling={cancelReplay.isPending}
          cancelError={cancelReplay.isError ? getErrorMessage(cancelReplay.error) : null}
          onCancel={() => cancelReplay.mutate(latestReplay.run.executionId)}
        />
      ) : null}

      {isError ? (
        <QueryError message={detail.error} onRetry={() => void detail.refetch()} />
      ) : detail.isLoading ? (
        <Surface>
          <div className="text-sm text-text-muted">Loading execution…</div>
        </Surface>
      ) : !data ? (
        <EmptyState
          icon={Play}
          title="Execution not found"
          description={`No execution matches ${id.slice(0, 16)}. Trigger a run from an active release to populate this view.`}
          action={
            <Link href="/app/releases">
              <Button>Open releases</Button>
            </Link>
          }
        />
      ) : (
        <>
          <div className="grid gap-4 md:grid-cols-4">
            <StatCard
              label="Status"
              value={status ?? 'unknown'}
              icon={Activity}
              hint={new Date(data.timestamp).toLocaleString()}
            />
            <StatCard
              label="Duration"
              value={`${(data.latencyMs / 1000).toFixed(2)}s`}
              icon={Clock}
              hint={data.environment}
            />
            <StatCard
              label="Cost"
              value={formatUsd(data.costUsd)}
              icon={DollarSign}
              hint={`${data.totalTokens.toLocaleString()} tokens`}
            />
            <StatCard
              label="Manifest"
              value={data.capabilityVersionId ? data.capabilityVersionId.slice(0, 12) + '…' : '—'}
              icon={Hash}
              hint={`${data.provider}/${data.model}`}
            />
          </div>

          {(data.replayCount !== undefined && data.replayCount > 0) || data.replayOf ? (
            <div className="flex flex-wrap items-center gap-3 rounded-md border border-border-subtle bg-surface-1 px-4 py-2 text-xs text-text-muted">
              {data.replayCount !== undefined && data.replayCount > 0 ? (
                <span>
                  Replayed <strong className="text-text-default">{data.replayCount}</strong>{' '}
                  {data.replayCount === 1 ? 'time' : 'times'}
                </span>
              ) : null}
              {data.replayOf ? (
                <Link
                  href={`/app/executions/${data.replayOf}`}
                  className="text-text-default underline-offset-2 hover:underline"
                >
                  View original execution
                </Link>
              ) : null}
            </div>
          ) : null}

          {status && (
            <div className="flex items-center gap-2">
              <span className="text-xs uppercase tracking-wider text-text-subtle">State</span>
              <StatusPill kind={statusKindOf(status)} />
            </div>
          )}

          <div className="grid gap-5 lg:grid-cols-2">
            <Surface padded={false}>
              <SurfaceHeader className="px-5 pt-5" title="Inputs" description="What was passed to the capability." />
              <pre tabIndex={0} className="mx-5 mb-5 max-h-96 overflow-auto rounded-md bg-surface-0 p-3 font-mono text-xs leading-relaxed text-text-default">
                {inputs ? JSON.stringify(inputs, null, 2) : '(no inputs recorded)'}
              </pre>
            </Surface>

            <Surface padded={false}>
              <SurfaceHeader className="px-5 pt-5" title="Outputs" description="What the capability returned." />
              <pre tabIndex={0} className="mx-5 mb-5 max-h-96 overflow-auto rounded-md bg-surface-0 p-3 font-mono text-xs leading-relaxed text-text-default">
                {outputs ? JSON.stringify(outputs, null, 2) : '(no outputs yet)'}
              </pre>
            </Surface>
          </div>

          {data.error && (
            <Surface>
              <div className="text-sm font-semibold text-destructive">Error</div>
              <p className="mt-1 text-sm text-text-default">{data.error}</p>
            </Surface>
          )}
        </>
      )}
    </div>
  );
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/** The execution's newest replay: its progress while it goes, then a link to the new execution and how it compared. */
function ReplayStatus({ replay, cancelling, cancelError, onCancel }: { replay: ReplayRun; cancelling: boolean; cancelError: string | null; onCancel: () => void }) {
  const { run, result } = replay;
  const done = run.progress.nodes.filter((node) => node.status !== 'running').length;
  return (
    <section aria-label="Latest replay" className="space-y-2 rounded-md border border-border-subtle bg-surface-1 px-4 py-3">
      <BackgroundJobStatus
        job={run}
        noun="replay"
        activity={run.progress.nodes.length === 0 ? 'Starting the replay' : `${done} of ${run.progress.nodes.length} nodes reached done`}
        cancelling={cancelling}
        cancelError={cancelError}
        onCancel={onCancel}
      />
      {result ? (
        <p className="text-sm text-text-default">
          Latest replay {result.outcome === 'diverged' ? `diverged on ${result.diff.changedNodes.length} node${result.diff.changedNodes.length === 1 ? '' : 's'}` : result.outcome}.{' '}
          <Link className="underline" href={`/app/executions/${encodeURIComponent(result.replayExecutionId)}`}>Open the replay</Link>
        </p>
      ) : null}
    </section>
  );
}
