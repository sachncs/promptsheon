'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import * as React from 'react';
import { AlertTriangle, ArrowLeft, FlaskConical, ListChecks } from 'lucide-react';
import { ApiError, datasetApi, evalApi, getErrorMessage, type EvalResult, type EvalRun } from '@/lib/api';
import { evalRunResultsView, scoredCasesText, type EvalRunResultsView } from '@/lib/eval-run-results';
import { datasetPageHref, expectedView } from '@/lib/dataset-cases';
import { useRequireSession } from '@/hooks/use-session';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { DataTable } from '@/components/brand/data-table';
import { StatusPill, statusKindOf } from '@/components/brand/status-pill';
import { EmptyState } from '@/components/brand/empty-state';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { QueryError } from '@/components/brand/query-error';
import { DatasetLabel } from '@/components/eval/eval-run-subject';

/** What the Cases card says about results it cannot count, by the state they are in. */
const RESULTS_NOTE: Readonly<Record<EvalRunResultsView['kind'], string | null>> = {
  loading: 'Loading results…',
  purged: 'Results deleted by retention',
  sealed: 'Results withheld: sealed dataset',
  loaded: null,
};

/** How often a running eval run and its results are read again. */
const EVAL_RUN_POLL_MS = 2_000;

export default function EvalRunPage() {
  const session = useRequireSession();
  const params = useParams<{ runId: string }>();
  const id = params.runId;
  const queryClient = useQueryClient();

  // The run is scored on the server: it is read again while it runs, and found again after a reload.
  const run = useQuery({
    queryKey: ['eval-run', id],
    queryFn: () => evalApi.get(id).then((r) => r.data),
    enabled: Boolean(id) && Boolean(session),
    refetchInterval: (query) => (query.state.data?.status === 'running' ? EVAL_RUN_POLL_MS : false),
  });
  const running = run.data?.status === 'running';

  const results = useQuery({
    queryKey: ['eval-run', id, 'results'],
    queryFn: () => evalApi.getResults(id).then((r) => r.data),
    enabled: Boolean(id) && Boolean(session),
    refetchInterval: running ? EVAL_RUN_POLL_MS : false,
  });

  // The run names its dataset by id; its name, sealed marker and capability come from the dataset itself.
  const datasetId = run.data?.datasetId;
  const dataset = useQuery({
    queryKey: ['dataset', datasetId],
    queryFn: () => datasetApi.get(datasetId!).then((r) => r.data),
    enabled: Boolean(datasetId) && Boolean(session),
  });

  const cancel = useMutation({
    mutationFn: () => evalApi.cancel(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['eval-run', id] });
    },
  });

  if (run.isLoading) return <div className="text-text-muted text-sm">Loading run…</div>;
  if (run.isError) return <QueryError message={run.error} onRetry={() => void run.refetch()} />;
  if (!run.data) {
    return (
      <EmptyState
        icon={FlaskConical}
        title="Eval run not found"
        description="The run may have been removed or the link is stale."
        action={
          <Link href="/app/eval">
            <Button variant="outline"><ArrowLeft className="mr-1.5 h-3.5 w-3.5" />Back to runs</Button>
          </Link>
        }
      />
    );
  }
  // A sealed dataset's per-case results are for admins only; the run's score and counts still show.
  const resultsSealed = results.error instanceof ApiError && results.error.code === 'DATASET_SEALED';
  if (results.isError && !resultsSealed) return <QueryError message={results.error} onRetry={() => void results.refetch()} />;

  const evalRun = run.data;
  // Until the results are read, once retention deleted them, or while they are withheld, nothing is counted from them.
  const resultsView = evalRunResultsView(evalRun, results.data, resultsSealed);
  const rows: EvalResult[] = resultsView.kind === 'loaded' ? resultsView.rows : [];
  const scoredText = scoredCasesText(resultsView, evalRun.total);
  const resultsNote = RESULTS_NOTE[resultsView.kind];

  return (
    <div className="space-y-6">
      <div>
        <Link href="/app/eval" className="inline-flex items-center gap-1.5 text-xs text-text-muted hover:text-text-default">
          <ArrowLeft className="h-3 w-3" />Eval runs
        </Link>
        <PageHeader
          eyebrow="Evaluation"
          title={`Run ${evalRun.id.slice(0, 8)}`}
          subtitle="Per-case results, scoring summary, and threshold gate visualisation."
          actions={
            <div className="flex items-center gap-2">
              <StatusPill kind={statusKindOf(evalRun.status, 'neutral')} label={evalRun.status} />
              {running ? (
                <Button size="sm" variant="outline" onClick={() => cancel.mutate()} disabled={cancel.isPending}>
                  {cancel.isPending ? 'Cancelling…' : 'Cancel run'}
                </Button>
              ) : null}
            </div>
          }
        />
      </div>

      {evalRun.freshStartReason ? (
        <section aria-label="Started afresh" className="rounded-xl border border-border-subtle bg-surface-1 p-4 text-sm text-text-muted">
          This evaluation started afresh, executing every case again, since the interrupted evaluation before it could not be continued: {evalRun.freshStartReason}.
        </section>
      ) : null}

      {evalRun.status === 'interrupted' ? <ResumeRun run={evalRun} scoredText={scoredText} /> : null}

      {running || evalRun.error || cancel.isError ? (
        <section aria-label="Run progress" className="rounded-xl border border-border-subtle bg-surface-1 p-4 text-sm">
          {running ? (
            <p aria-live="polite" className="text-text-default">
              {evalRun.total === 0 ? 'Starting…' : (scoredText ?? 'Reading scored cases…')} · the run keeps going if you leave this page
            </p>
          ) : null}
          {evalRun.error ? <p className="text-text-muted">Ended {evalRun.status}: {evalRun.error}</p> : null}
          {cancel.isError ? <p role="alert" className="text-destructive">{getErrorMessage(cancel.error, 'The run could not be cancelled.')}</p> : null}
        </section>
      ) : null}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <div className="rounded-xl border border-border-subtle bg-surface-1 p-5">
          <div className="text-xs uppercase tracking-wider text-text-subtle">Score</div>
          <div className="mt-3 text-3xl font-semibold text-text-strong">
            {(evalRun.score * 100).toFixed(1)}%
          </div>
          <div className="mt-1 text-sm text-text-muted">Scored by {evalRun.scorer}</div>
        </div>
        <div className="rounded-xl border border-border-subtle bg-surface-1 p-5">
          <div className="text-xs uppercase tracking-wider text-text-subtle">Cases</div>
          <div className="mt-3 text-3xl font-semibold text-text-strong">{resultsView.kind === 'loaded' ? rows.length : '—'}</div>
          {resultsNote ? <div className="mt-1 text-sm text-text-muted">{resultsNote}</div> : null}
          <div className="mt-1">
            {dataset.isPending ? (
              <span className="text-sm text-text-muted">Loading dataset…</span>
            ) : dataset.isError && !(dataset.error instanceof ApiError && dataset.error.status === 404) ? (
              <span className="text-sm text-text-muted">Dataset could not be read</span>
            ) : (
              <DatasetLabel
                name={dataset.data?.name ?? null}
                sealed={dataset.data?.sealed ?? false}
                href={dataset.data ? datasetPageHref(dataset.data.capabilityId, dataset.data.id) : undefined}
              />
            )}
          </div>
        </div>
        <div className="rounded-xl border border-border-subtle bg-surface-1 p-5">
          <div className="text-xs uppercase tracking-wider text-text-subtle">Failed cases</div>
          <div className="mt-3 text-3xl font-semibold text-warning">
            {evalRun.failed}
          </div>
          <div className="mt-1 text-sm text-text-muted">of {evalRun.total} total cases</div>
        </div>
      </div>

      <Surface padded={false}>
        <SurfaceHeader
          className="px-5 pt-5"
          title="Per-case results"
          description="Each case's input, the answer it expected and the answer the agent gave, with failures and latency."
          actions={<ListChecks className="h-4 w-4 text-text-muted" />}
        />
        <DataTable
          className="rounded-none border-0 border-t border-border-subtle"
          rows={rows}
          rowKey={(row) => row.id}
          columns={[
            {
              key: 'case',
              header: 'Case',
              render: (row) => (
                <span className="text-xs">
                  <span className="text-text-strong">Case {row.seq}</span>
                  {row.case?.description ? <span className="block text-text-muted">{row.case.description}</span> : null}
                  {row.case === null ? <span className="block text-text-muted">Removed from its dataset</span> : null}
                </span>
              ),
            },
            { key: 'input', header: 'Input', render: (row) => <ClippedText text={row.case?.inputs} /> },
            { key: 'expected', header: 'Expected', render: (row) => <ClippedText text={row.case ? expectedView(row.case.expected).text : undefined} /> },
            { key: 'actual', header: 'Actual', render: (row) => <ClippedText text={row.actual} /> },
            { key: 'error', header: 'Error', render: (row) => row.error ? <span className="inline-flex items-center gap-1 text-xs text-destructive"><AlertTriangle className="size-3" />{row.error.slice(0, 80)}</span> : '—' },
            { key: 'latency', header: 'Latency', render: (row) => `${row.latencyMs.toLocaleString()}ms` },
            { key: 'decision', header: 'Decision', render: (row) => <StatusPill kind={row.passed ? 'approved' : 'rejected'} label={row.passed ? 'pass' : 'fail'} /> },
          ]}
          empty={<ResultsEmpty view={resultsView} running={running} />}
        />
      </Surface>
    </div>
  );
}

/** Longest text a per-case cell shows; the whole text is its tooltip. */
const CELL_TEXT_MAX = 120;

/** A case value in a table cell, cut at {@link CELL_TEXT_MAX} characters; a dash when it is not known. */
function ClippedText({ text }: { text: string | undefined }) {
  if (text === undefined) return <span className="text-text-muted">—</span>;
  const clipped = text.length > CELL_TEXT_MAX ? `${text.slice(0, CELL_TEXT_MAX)}…` : text;
  return <span title={clipped === text ? undefined : text} className="break-all font-mono text-xs text-text-default">{clipped}</span>;
}

/** What the per-case table says when it has no rows: why it has none. */
function ResultsEmpty({ view, running }: { view: EvalRunResultsView; running: boolean }) {
  if (view.kind === 'loading') {
    return <div role="status" className="p-6 text-sm text-text-muted">Loading results…</div>;
  }
  if (view.kind === 'sealed') {
    return (
      <EmptyState
        icon={FlaskConical}
        title="Results withheld"
        description="This run scored a sealed, held-out dataset: its per-case results are visible to admins only. Its score and counts are shown above."
      />
    );
  }
  if (view.kind === 'purged') {
    return (
      <EmptyState
        icon={FlaskConical}
        title="Results deleted"
        description={`Retention deleted this run's per-case results on ${new Date(view.purgedAt).toLocaleString()}. Its score and counts are kept.`}
      />
    );
  }
  return running ? (
    <EmptyState icon={FlaskConical} title="No results yet" description="The scorer is still running. Results stream in as cases complete." />
  ) : (
    <EmptyState icon={FlaskConical} title="No results" description="This run ended without scoring any case." />
  );
}

/**
 * What can be done with an interrupted run: an external one is resumed against its agent endpoint,
 * asked for again since the server never stores it, as a new run that scores only the cases left.
 * A release run continues when its release is evaluated again; a run continued already, or whose
 * results retention deleted, is not resumed.
 */
function ResumeRun({ run, scoredText }: { run: EvalRun; scoredText: string | null }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [actualUrl, setActualUrl] = React.useState('');
  const resume = useMutation({
    mutationFn: () => evalApi.resume(run.id, { getActualUrl: actualUrl.trim() }).then((r) => r.data),
    onSuccess: (continuation) => {
      void queryClient.invalidateQueries({ queryKey: ['eval-run', run.id] });
      router.push(`/app/eval/${continuation.id}`);
    },
  });

  let body: React.ReactNode;
  if (run.resumedAs) {
    body = (
      <p className="text-text-muted">
        Resumed as <Link href={`/app/eval/${run.resumedAs}`} className="text-text-default underline">run {run.resumedAs.slice(0, 8)}</Link>.
      </p>
    );
  } else if (run.resultsPurgedAt) {
    body = <p className="text-text-muted">This run cannot be resumed: retention deleted the results it had scored. Start a new run instead.</p>;
  } else if (run.source === 'release') {
    body = <p className="text-text-muted">Evaluate the release again to continue this run from the cases it had scored.</p>;
  } else if (run.source === 'suite') {
    body = (
      <p className="text-text-muted">
        A suite&apos;s dataset run starts again rather than resuming.{' '}
        {run.suiteId ? <Link href={`/app/eval/suites/${run.suiteId}`} className="text-text-default underline">Run the suite again</Link> : 'Run the suite again'} to score every case.
      </p>
    );
  } else {
    const urlId = `resume-endpoint-${run.id}`;
    body = (
      <form
        aria-describedby={`${urlId}-hint`}
        className="flex flex-col gap-3 md:flex-row md:items-end"
        onSubmit={(event) => {
          event.preventDefault();
          resume.mutate();
        }}
      >
        <div className="flex-1 space-y-1.5">
          <p id={`${urlId}-hint`} className="text-text-default">
            {scoredText ? `Its server stopped after ${scoredText}.` : `Its server stopped before all ${run.total} cases were scored.`} Resuming scores, and charges, only the cases it had left, against the endpoint you give again.
          </p>
          <Label htmlFor={urlId}>Agent endpoint URL</Label>
          <Input
            id={urlId}
            type="url"
            required
            value={actualUrl}
            onChange={(event) => setActualUrl(event.target.value)}
            placeholder="https://your-agent.example/evaluate"
          />
        </div>
        <Button type="submit" disabled={!actualUrl.trim() || resume.isPending}>
          {resume.isPending ? 'Resuming…' : 'Resume run'}
        </Button>
      </form>
    );
  }

  return (
    <section aria-label="Resume interrupted run" className="space-y-3 rounded-xl border border-border-subtle bg-surface-1 p-4 text-sm">
      {body}
      {resume.isError ? <p role="alert" className="text-destructive">{getErrorMessage(resume.error, 'The run could not be resumed.')}</p> : null}
    </section>
  );
}
