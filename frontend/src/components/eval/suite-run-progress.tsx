'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Play, Square } from 'lucide-react';
import { evalSuiteApi, getErrorMessage, type EvalSuiteRun } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { StatusPill, statusKindOf } from '@/components/brand/status-pill';

/** How often a running suite run is read again. */
export const SUITE_RUN_POLL_MS = 2_000;

/** The query key of one suite run and its trial results, shared by every view of it. */
export function suiteRunKey(suiteId: string, runId: string | null): readonly unknown[] {
  return ['eval-suite-run', suiteId, runId];
}

/** Reads one suite run with its trial results, again every {@link SUITE_RUN_POLL_MS} while it runs. */
export function useSuiteRun(suiteId: string, runId: string | null) {
  return useQuery({
    queryKey: suiteRunKey(suiteId, runId),
    queryFn: () => evalSuiteApi.runDetail(suiteId, runId ?? ''),
    enabled: Boolean(suiteId && runId),
    refetchInterval: (query) => (query.state.data?.run.status === 'running' ? SUITE_RUN_POLL_MS : false),
  });
}

/** Whole seconds between `startedAt` and `finishedAt`, or now while the run has not ended. */
function elapsedSeconds(run: EvalSuiteRun): number {
  const end = run.finishedAt ? Date.parse(run.finishedAt) : Date.now();
  return Math.max(0, Math.round((end - Date.parse(run.startedAt)) / 1000));
}

/** What a run that ended without a score is shown as. */
const STOPPED_LABEL: Partial<Record<EvalSuiteRun['status'], string>> = {
  cancelled: 'Cancelled',
  interrupted: 'Interrupted: the server stopped',
  failed: 'Failed',
};

/**
 * A suite run the server grades in the background: its status, the trials
 * graded so far, the time it has taken, while it runs a cancel button, and
 * once interrupted a resume button when its trials can be produced again.
 * The run is read from the server, so it is found again after a reload.
 */
export function SuiteRunProgress({ suiteId, runId, label = 'Suite run' }: { suiteId: string; runId: string; label?: string }) {
  const queryClient = useQueryClient();
  const run = useSuiteRun(suiteId, runId);
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: suiteRunKey(suiteId, runId) });
    void queryClient.invalidateQueries({ queryKey: ['eval-suite-runs', suiteId] });
  };
  const cancel = useMutation({ mutationFn: () => evalSuiteApi.cancel(suiteId, runId), onSuccess: refresh });
  const resume = useMutation({ mutationFn: () => evalSuiteApi.resume(suiteId, runId), onSuccess: refresh });

  const current = run.data?.run;
  return (
    <section aria-label={label} className="space-y-2 rounded-lg border border-border-subtle bg-surface-1/50 p-3 text-sm">
      {run.isError ? <p role="alert" className="text-destructive">{getErrorMessage(run.error, 'The run could not be read.')}</p> : null}
      {!current ? (
        <p className="text-text-muted">Loading the run…</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <StatusPill kind={statusKindOf(current.status, 'pending')} label={current.status} />
              <span className="font-mono text-xs text-text-subtle">{current.id.slice(0, 14)}</span>
            </div>
            {current.status === 'running' ? (
              <Button size="sm" variant="outline" onClick={() => cancel.mutate()} disabled={cancel.isPending}>
                <Square className="mr-1.5 h-3 w-3" />{cancel.isPending ? 'Cancelling…' : 'Cancel run'}
              </Button>
            ) : null}
            {current.status === 'interrupted' && current.resumable ? (
              <Button size="sm" variant="outline" onClick={() => resume.mutate()} disabled={resume.isPending}>
                <Play className="mr-1.5 h-3 w-3" />{resume.isPending ? 'Resuming…' : 'Resume run'}
              </Button>
            ) : null}
          </div>
          <p className="text-text-default" aria-live="polite">
            {current.completedTrials} of {current.n} trials graded · {elapsedSeconds(current)}s
            {current.status === 'completed' ? ` · score ${(current.rawScore * 100).toFixed(0)}% · ${current.passed ? 'passed' : 'did not pass'}` : ''}
          </p>
          {STOPPED_LABEL[current.status] ? (
            <p className="text-xs text-text-muted">{STOPPED_LABEL[current.status]}{current.error ? `: ${current.error}` : ''}</p>
          ) : null}
          {cancel.isError ? <p role="alert" className="text-xs text-destructive">{getErrorMessage(cancel.error, 'The run could not be cancelled.')}</p> : null}
          {resume.isError ? <p role="alert" className="text-xs text-destructive">{getErrorMessage(resume.error, 'The run could not be resumed.')}</p> : null}
        </>
      )}
    </section>
  );
}
