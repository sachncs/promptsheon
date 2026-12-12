'use client';

import { useParams, useRouter } from 'next/navigation';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as React from 'react';
import { evalApi, releaseApi, datasetApi, type EvalRun, type Dataset } from '@/lib/api';
import { useRequireSession } from '@/hooks/use-session';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { DataTable } from '@/components/brand/data-table';
import { StatusPill, statusKindOf } from '@/components/brand/status-pill';
import { Progress } from '@/components/ui/progress';
import { EmptyState } from '@/components/brand/empty-state';
import { FlaskConical } from 'lucide-react';
import { FreshStartNote } from '@/components/eval/fresh-start-note';
import { QueryError } from '@/components/brand/query-error';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useToast } from '@/components/brand/toast';
import { getErrorMessage } from '@/lib/errors';

/** How often the runs are read again while one is running. */
const EVAL_RUN_POLL_MS = 3_000;

/** Datasets read per page for the dataset select; more are loaded on request. */
const DATASET_PAGE_SIZE = 100;

export default function EvalRunsPage() {
  const params = useParams<{ capabilityId: string }>();
  const capabilityId = params.capabilityId;
  const session = useRequireSession();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const releases = useQuery({
    queryKey: ['releases', capabilityId],
    queryFn: () => releaseApi.list(capabilityId).then((r) => r.data),
    enabled: Boolean(capabilityId) && Boolean(session),
  });
  const datasets = useInfiniteQuery({
    queryKey: ['datasets', capabilityId, 'select'],
    queryFn: ({ pageParam }) => datasetApi.list(capabilityId, pageParam, DATASET_PAGE_SIZE),
    initialPageParam: 1,
    getNextPageParam: (last, pages) => (pages.length * DATASET_PAGE_SIZE < last.total ? pages.length + 1 : undefined),
    enabled: Boolean(capabilityId) && Boolean(session),
  });
  const evaluators = useQuery({
    queryKey: ['eval-evaluators'],
    queryFn: () => evalApi.evaluators().then((r) => r.data),
    enabled: Boolean(session),
  });

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['eval-runs', capabilityId],
    queryFn: async () => {
      const releaseRows = releases.data ?? [];
      const grouped = await Promise.all(releaseRows.map((release) => evalApi.list(release.id).then((r) => r.data)));
      return grouped.flat().sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    },
    enabled: Boolean(capabilityId) && Boolean(session) && releases.isSuccess,
    // Runs are scored on the server, so the list is read again while one is still running.
    refetchInterval: (query) => (query.state.data?.some((run) => run.status === 'running') ? EVAL_RUN_POLL_MS : false),
  });

  const [releaseId, setReleaseId] = React.useState('');
  const [datasetId, setDatasetId] = React.useState('');
  const [scorer, setScorer] = React.useState('deterministic');
  const [actualUrl, setActualUrl] = React.useState('');
  const selectedReleaseId = releaseId || releases.data?.[0]?.id || '';
  const selectedDatasetId = datasetId || datasets.data?.pages[0]?.data[0]?.id || '';
  const selectedScorer = scorer || evaluators.data?.[0] || 'deterministic';

  const createRun = useMutation({
    mutationFn: async () => {
      const created = await evalApi.create({ releaseId: selectedReleaseId, datasetId: selectedDatasetId, scorer: selectedScorer });
      if (!actualUrl.trim()) return created.data;
      return (await evalApi.run({ evalRunId: created.data.id, getActualUrl: actualUrl.trim() })).data;
    },
    onSuccess: (run) => {
      queryClient.invalidateQueries({ queryKey: ['eval-runs', capabilityId] });
      toast({ title: actualUrl.trim() ? 'Eval run started' : 'Eval run created', variant: 'success' });
      router.push(`/app/eval/${run.id}`);
    },
    onError: (err) => toast({ title: 'Eval run failed', description: getErrorMessage(err), variant: 'destructive' }),
  });

  const evaluateRelease = useMutation({
    mutationFn: () => releaseApi.evaluate(selectedReleaseId),
    onSuccess: (started) => {
      queryClient.invalidateQueries({ queryKey: ['eval-runs', capabilityId] });
      toast({
        title: 'Release evaluation started',
        // An interrupted evaluation that could not be continued starts afresh, executing (and charging) every case again: say why.
        description: started.freshStartReason
          ? `Started afresh, since the interrupted evaluation could not be continued: ${started.freshStartReason}.`
          : 'Its runs appear below as each dataset finishes.',
        variant: 'success',
      });
    },
    onError: (err) => toast({ title: 'Could not evaluate the release', description: getErrorMessage(err), variant: 'destructive' }),
  });

  const rows: EvalRun[] = data ?? [];
  // The selected release's evaluation still running, if any; cancelling one of its runs cancels it all.
  const runningEvaluation = rows.find((run) => run.releaseId === selectedReleaseId && run.source === 'release' && run.status === 'running');
  const cancelEvaluation = useMutation({
    mutationFn: (runId: string) => evalApi.cancel(runId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['eval-runs', capabilityId] });
      toast({ title: 'Release evaluation cancelled', variant: 'success' });
    },
    onError: (err) => toast({ title: 'Could not cancel the evaluation', description: getErrorMessage(err), variant: 'destructive' }),
  });

  if (!session) return null;

  if (isError) {
    return <QueryError message={error} onRetry={() => void refetch()} />;
  }

  const releaseRows = releases.data ?? [];
  const datasetRows: Dataset[] = datasets.data?.pages.flatMap((page) => page.data) ?? [];
  const moreDatasets = (datasets.data?.pages.at(-1)?.total ?? 0) - datasetRows.length;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Capability"
        title="Eval runs"
        subtitle="Run-on-save evals against this capability. Score is the per-case mean across the suite."
      />

      <Surface>
        <SurfaceHeader title="Run an evaluation" description="Evaluate a release to run it on every dataset case; only that run can promote it. Or score an outside agent endpoint for comparison." />
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Release">
            <Select value={selectedReleaseId} onValueChange={setReleaseId}>
              <SelectTrigger><SelectValue placeholder="Select a release" /></SelectTrigger>
              <SelectContent>{releaseRows.map((release) => <SelectItem key={release.id} value={release.id}>v{release.capabilityVersion} · {release.environment} · {release.status}</SelectItem>)}</SelectContent>
            </Select>
          </Field>
          <Field label="Dataset">
            <Select value={selectedDatasetId} onValueChange={setDatasetId}>
              <SelectTrigger><SelectValue placeholder="Select a dataset" /></SelectTrigger>
              <SelectContent>{datasetRows.map((dataset) => <SelectItem key={dataset.id} value={dataset.id}>{dataset.name}</SelectItem>)}</SelectContent>
            </Select>
            {moreDatasets > 0 ? (
              <div className="mt-1 flex items-center gap-2 text-xs text-text-muted">
                <span>Showing {datasetRows.length}; {moreDatasets} more.</span>
                <Button type="button" size="sm" variant="ghost" onClick={() => void datasets.fetchNextPage()} disabled={datasets.isFetchingNextPage}>
                  {datasets.isFetchingNextPage ? 'Loading…' : 'Load more datasets'}
                </Button>
              </div>
            ) : null}
          </Field>
          <Field label="Scorer">
            <Select value={selectedScorer} onValueChange={setScorer}>
              <SelectTrigger><SelectValue placeholder="Select a scorer" /></SelectTrigger>
              <SelectContent>{(evaluators.data ?? ['deterministic']).map((name) => <SelectItem key={name} value={name}>{name}</SelectItem>)}</SelectContent>
            </Select>
          </Field>
          <Field label="Agent endpoint">
            <Input value={actualUrl} onChange={(event) => setActualUrl(event.target.value)} placeholder="https://your-agent.example/evaluate" />
          </Field>
        </div>
        <div className="mt-4 flex items-center justify-between gap-3">
          <p className="text-xs text-text-muted">The endpoint receives each case input and must return the agent output. A run needs at least one dataset case. Scores from an outside endpoint are for comparison only: a release is promoted on the product&apos;s own evaluation of it.</p>
          <div className="flex gap-2">
            {runningEvaluation ? (
              <Button variant="outline" onClick={() => cancelEvaluation.mutate(runningEvaluation.id)} disabled={cancelEvaluation.isPending}>
                {cancelEvaluation.isPending ? 'Cancelling…' : 'Cancel evaluation'}
              </Button>
            ) : (
              <Button variant="outline" onClick={() => evaluateRelease.mutate()} disabled={!selectedReleaseId || evaluateRelease.isPending}>
                {evaluateRelease.isPending ? 'Starting…' : 'Evaluate release'}
              </Button>
            )}
            <Button onClick={() => createRun.mutate()} disabled={!selectedReleaseId || !selectedDatasetId || !selectedScorer || !actualUrl.trim() || createRun.isPending}>
              {createRun.isPending ? 'Starting…' : 'Create and run'}
            </Button>
          </div>
        </div>
      </Surface>

      <Surface padded={false}>
        <SurfaceHeader className="px-5 pt-5" title="Recent runs" description={`${rows.length} recorded`} />
        {rows.length === 0 ? (
          <EmptyState
            icon={FlaskConical}
            title="No eval runs yet"
            description={isLoading ? 'Loading…' : 'Activate a release to start collecting eval runs.'}
            className="m-5 border-0 bg-transparent shadow-none p-12"
          />
        ) : (
          <DataTable
            className="rounded-none border-0 border-t border-border-subtle"
            rows={rows}
            rowKey={(r) => r.id}
            onRowClick={(r) => router.push(`/app/eval/${r.id}`)}
            columns={[
              { key: 'id', header: 'Run', render: (r) => <span className="font-mono text-xs">{r.id.slice(0, 12)}…</span> },
              { key: 'scorer', header: 'Scorer', render: (r) => r.scorer || '—' },
              {
                key: 'score',
                header: 'Score',
                render: (r) => {
                  const s = r.score;
                  return (
                    <div className="flex items-center gap-2 w-40">
                      <Progress value={s * 100} aria-label={`Score of run ${r.id.slice(0, 12)}`} />
                      <span className="text-xs text-text-muted">{(s * 100).toFixed(0)}%</span>
                    </div>
                  );
                },
              },
              {
                key: 'status',
                header: 'Status',
                render: (r) => (
                  <div className="space-y-1">
                    <StatusPill kind={statusKindOf(r.status, 'neutral')} label={r.status === 'running' ? `running · ${r.total} cases` : r.status} />
                    <FreshStartNote reason={r.freshStartReason} />
                  </div>
                ),
              },
              {
                key: 'started',
                header: 'Started',
                render: (r) => r.startedAt ? new Date(r.startedAt).toLocaleString() : '—',
              },
            ]}
          />
        )}
      </Surface>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="space-y-2 text-xs uppercase tracking-wider text-text-subtle"><span>{label}</span>{children}</label>;
}
