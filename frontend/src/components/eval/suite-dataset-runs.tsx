'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Database, Lock, Play } from 'lucide-react';
import { datasetApi, evalApi, evalSuiteApi, getErrorMessage, userApi, type EvalSuiteDetail } from '@/lib/api';
import { datasetChoices, pickedChanged, runReleaseLabel, suiteRunBlocker, togglePicked } from '@/lib/suite-datasets';
import { SEALED_DATASET_EXPLANATION } from '@/lib/dataset-cases';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { StatusPill, statusKindOf } from '@/components/brand/status-pill';
import { Button } from '@/components/ui/button';
import { DatasetLabel } from '@/components/eval/eval-run-subject';

/** How often the page reads a suite's dataset runs again while one is running. */
const DATASET_RUN_POLL_MS = 2_000;

/**
 * The suite's first mode: it picks datasets of its capability, and running it executes the
 * capability's current release on every case and grades the answers with the suite. Each
 * dataset's run is an ordinary eval run, listed here and under Evaluation runs.
 */
export function SuiteDatasetRuns({ detail }: { detail: EvalSuiteDetail }) {
  const { suite } = detail;
  const queryClient = useQueryClient();
  const saved = detail.datasets.map((dataset) => dataset.id);
  const [picked, setPicked] = useState<string[] | null>(null);
  const shownPicked = picked ?? saved;

  const me = useQuery({ queryKey: ['me'], queryFn: () => userApi.me().then((r) => r.data) });
  const isAdmin = me.data?.role === 'admin';
  const available = useQuery({
    queryKey: ['datasets', suite.capabilityId, 'suite-picker'],
    queryFn: () => datasetApi.list(suite.capabilityId).then((r) => r.data),
  });
  const runs = useQuery({
    queryKey: ['eval-runs', 'suite', suite.id],
    queryFn: () => evalApi.listForSuite(suite.id),
    refetchInterval: (query) => (query.state.data?.some((run) => run.status === 'running') ? DATASET_RUN_POLL_MS : false),
  });

  const save = useMutation({
    mutationFn: () => evalSuiteApi.setDatasets(suite.id, shownPicked),
    onSuccess: () => {
      setPicked(null);
      void queryClient.invalidateQueries({ queryKey: ['eval-suite', suite.id] });
    },
  });
  const start = useMutation({
    mutationFn: () => evalSuiteApi.evaluate(suite.id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['eval-runs'] });
    },
  });

  const choices = datasetChoices(available.data ?? [], detail.datasets, isAdmin);
  const unsaved = pickedChanged(saved, shownPicked);
  const running = runs.data?.some((run) => run.status === 'running') ?? false;
  const blocker = unsaved ? 'Save the datasets before running the suite.' : suiteRunBlocker({ datasets: detail.datasets, release: detail.release, isAdmin });

  return (
    <Surface>
      <SurfaceHeader
        title="Run the agent on datasets"
        description="Executes the capability's current release on every case of the datasets picked here and grades each answer with this suite. Each dataset's run appears below and under Evaluation runs; the run keeps going if you leave."
      />
      <p className="mb-3 text-sm text-text-default">
        {detail.release ? (
          <>
            Runs release{' '}
            <Link href={`/app/releases/${detail.release.id}`} className="text-brand-highlight underline">
              {runReleaseLabel(detail.release)}
            </Link>
            .
          </>
        ) : (
          <span className="text-text-muted">The capability has no release yet, so there is nothing to run.</span>
        )}
      </p>

      <fieldset className="space-y-2" aria-describedby="suite-datasets-help">
        <legend className="mb-1 text-xs uppercase tracking-wider text-text-subtle">Datasets this suite runs</legend>
        {available.isError ? <p className="text-sm text-destructive">The capability&apos;s datasets could not be loaded.</p> : null}
        {!available.isLoading && choices.length === 0 ? (
          <p className="text-sm text-text-muted">
            The capability has no datasets yet.{' '}
            <Link href={`/app/capabilities/${suite.capabilityId}/datasets`} className="text-brand-highlight underline">Create one</Link>.
          </p>
        ) : null}
        {choices.map((choice) => (
          <label key={choice.id} className="flex items-center gap-2 text-sm text-text-default">
            <input
              type="checkbox"
              checked={shownPicked.includes(choice.id)}
              disabled={choice.locked}
              onChange={() => setPicked(togglePicked(shownPicked, choice.id))}
            />
            <Database className="size-3.5 text-text-subtle" aria-hidden="true" />
            {choice.name}
            {choice.sealed ? (
              <span className="inline-flex items-center gap-1 text-xs text-text-muted" title={SEALED_DATASET_EXPLANATION}>
                <Lock className="size-3" aria-hidden="true" />sealed{choice.locked ? ' · admins only' : ''}
              </span>
            ) : null}
          </label>
        ))}
        <p id="suite-datasets-help" className="text-xs text-text-muted">
          Only datasets of this suite&apos;s capability can be picked. Sealed datasets are added, removed and run by admins only.
        </p>
      </fieldset>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button variant="outline" onClick={() => save.mutate()} disabled={!unsaved || save.isPending}>
          {save.isPending ? 'Saving…' : 'Save datasets'}
        </Button>
        <Button onClick={() => start.mutate()} disabled={blocker !== null || running || start.isPending} aria-describedby={blocker ? 'suite-run-blocker' : undefined}>
          <Play className="mr-1.5 h-3.5 w-3.5" />{start.isPending ? 'Starting…' : running ? 'Running…' : 'Run on datasets'}
        </Button>
      </div>
      {blocker ? <p id="suite-run-blocker" className="mt-2 text-sm text-text-muted">{blocker}</p> : null}
      {save.isError ? <p role="alert" className="mt-2 text-sm text-destructive">{getErrorMessage(save.error, 'The datasets could not be saved.')}</p> : null}
      {start.isError ? <p role="alert" className="mt-2 text-sm text-destructive">{getErrorMessage(start.error, 'The suite could not run its datasets.')}</p> : null}

      <section aria-label="Dataset runs" className="mt-4 border-t border-border-subtle pt-4">
        <div className="mb-2 text-xs uppercase tracking-wider text-text-subtle">Dataset runs</div>
        {runs.isError ? <p className="text-sm text-destructive">The suite&apos;s dataset runs could not be loaded.</p> : null}
        {!runs.isError && (runs.data?.length ?? 0) === 0 ? <p className="text-sm text-text-muted">No dataset runs yet.</p> : null}
        <ul className="space-y-2">
          {(runs.data ?? []).map((run) => (
            <li key={run.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-subtle px-3 py-2 text-sm">
              <span className="flex flex-wrap items-center gap-3">
                <Link href={`/app/eval/${run.id}`} className="font-mono text-xs text-brand-highlight hover:underline" aria-label={`Open run ${run.id.slice(0, 8)} on ${run.datasetName ?? 'a deleted dataset'}`}>
                  {run.id.slice(0, 8)}…
                </Link>
                <DatasetLabel name={run.datasetName} sealed={run.datasetSealed} />
                <span className="text-text-muted">{new Date(run.startedAt).toLocaleString()}</span>
              </span>
              <span className="flex items-center gap-2">
                <span className="text-text-muted">{run.status === 'running' ? `${run.total} cases` : `${(run.score * 100).toFixed(0)}% · ${run.passed}/${run.total} passed`}</span>
                <StatusPill kind={statusKindOf(run.status, 'pending')} />
              </span>
            </li>
          ))}
        </ul>
      </section>
    </Surface>
  );
}
