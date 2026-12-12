'use client';

import * as React from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { intentApi, projectApi, type ArchitectReport } from '@/lib/api';
import { getErrorMessage } from '@/lib/errors';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ThemedSelect } from '@/components/brand/themed-select';
import { StatusPill, type StatusKind } from '@/components/brand/status-pill';

const ELAPSED_TICK_MS = 1_000;
/** Id of the page section where a build's access requests are decided. */
export const INTENT_BUILDS_SECTION_ID = 'intent-builds';

const STATUS: Record<ArchitectReport['status'], { kind: StatusKind; label: string }> = {
  built: { kind: 'active', label: 'Built and evaluated' },
  'awaiting-grants': { kind: 'warning', label: 'Waiting for access decisions' },
  failed: { kind: 'error', label: 'Failed' },
  cancelled: { kind: 'neutral', label: 'Cancelled' },
};
const STEP_LABEL: Record<ArchitectReport['steps'][number]['step'], string> = {
  plan: 'Plan',
  build: 'Build',
  grants: 'Access',
  evaluate: 'Evaluate',
};
const STEP_STATUS: Record<ArchitectReport['steps'][number]['outcome'], { kind: StatusKind; label: string }> = {
  done: { kind: 'active', label: 'Done' },
  reused: { kind: 'neutral', label: 'Already done' },
  waiting: { kind: 'warning', label: 'Waiting' },
  failed: { kind: 'error', label: 'Failed' },
  cancelled: { kind: 'neutral', label: 'Cancelled' },
};
const CASE_STATUS: Record<NonNullable<ArchitectReport['evaluation']>['results'][number]['status'], { kind: StatusKind; label: string }> = {
  delivered: { kind: 'active', label: 'Passed' },
  incomplete: { kind: 'warning', label: 'Checks unmet' },
  failed: { kind: 'error', label: 'Run failed' },
};

const usd = (value: number): string => `$${value.toFixed(4)}`;
const percent = (value: number): string => `${(value * 100).toFixed(0)}%`;

function elapsedText(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/**
 * The architect: plans, builds and evaluates the confirmed intent in one run,
 * with each step shown as it was recorded. It stops for access a person must
 * decide, and points to where that is decided. The first build needs a
 * project; later ones rebuild into the same capability.
 */
export function IntentArchitect({ intentId, workspaceId, confirmedSeq }: { intentId: string; workspaceId: string; confirmedSeq: number }) {
  const qc = useQueryClient();
  const versions = useQuery({ queryKey: ['intents', 'versions', intentId], queryFn: () => intentApi.versions(intentId) });
  // The confirmed version's per-run budget is what each dev case may spend.
  const budgetUsd = versions.data?.find((version) => version.seq === confirmedSeq)?.spec.budget.maxCostUsdPerRun;
  const builds = useQuery({ queryKey: ['intents', 'builds', intentId], queryFn: () => intentApi.builds(intentId) });
  const firstBuild = builds.data?.length === 0;
  const projects = useQuery({
    queryKey: ['projects', 'intent', workspaceId],
    queryFn: () => projectApi.list(workspaceId).then((r) => r.data),
    enabled: firstBuild,
  });
  const [projectId, setProjectId] = React.useState('');
  const [name, setName] = React.useState('');
  const chosenProject = projectId || projects.data?.[0]?.id || '';
  const [startedAt, setStartedAt] = React.useState<number | null>(null);
  const [elapsedMs, setElapsedMs] = React.useState(0);
  const [cancelRequested, setCancelRequested] = React.useState(false);
  const controller = React.useRef<AbortController | null>(null);
  const formId = React.useId();

  const run = useMutation({
    mutationFn: () => {
      controller.current?.abort();
      const current = new AbortController();
      controller.current = current;
      const trimmed = name.trim();
      return intentApi.architect(intentId, {
        ...(firstBuild ? { projectId: chosenProject } : {}),
        ...(trimmed ? { capabilityName: trimmed } : {}),
      }, current.signal);
    },
    onSettled: () => {
      setStartedAt(null);
      void qc.invalidateQueries({ queryKey: ['intents', 'plan', intentId] });
      void qc.invalidateQueries({ queryKey: ['intents', 'builds', intentId] });
    },
  });
  const cancelled = run.isError && cancelRequested;

  // A run left going when the page goes away is cancelled, so the server stops spending on it.
  React.useEffect(() => () => controller.current?.abort(), []);

  React.useEffect(() => {
    if (startedAt === null) return undefined;
    const tick = () => setElapsedMs(Date.now() - startedAt);
    const timer = window.setInterval(tick, ELAPSED_TICK_MS);
    return () => window.clearInterval(timer);
  }, [startedAt]);

  const canStart = !builds.isLoading && (!firstBuild || Boolean(chosenProject));

  return (
    <div className="space-y-4 text-sm">
      <form
        className="space-y-3"
        aria-describedby={`${formId}-about`}
        onSubmit={(event) => {
          event.preventDefault();
          if (run.isPending) {
            setCancelRequested(true);
            controller.current?.abort();
            return;
          }
          setElapsedMs(0);
          setCancelRequested(false);
          setStartedAt(Date.now());
          run.mutate();
        }}
      >
        <p id={`${formId}-about`} className="text-text-muted">
          Plans version {confirmedSeq} unless it is planned, builds it unless it is built, then runs each of its dev cases through the agent
          and has every criterion and non-goal verified.{budgetUsd === undefined ? '' : ` Each case may spend up to ${usd(budgetUsd)}.`} Nothing is released, and any access the
          build asks for waits for a person to decide.
        </p>
        {firstBuild ? (
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <span className="block text-xs text-text-muted">Project</span>
              <ThemedSelect
                ariaLabel="Project to build into"
                value={chosenProject}
                onValueChange={setProjectId}
                options={(projects.data ?? []).map((project) => ({ value: project.id, label: project.name }))}
                placeholder={projects.isLoading ? 'Loading projects…' : 'No projects in this workspace'}
              />
            </div>
            <label className="space-y-1">
              <span className="block text-xs text-text-muted">Name of the capability to evaluate (optional)</span>
              <Input value={name} maxLength={200} disabled={run.isPending} onChange={(event) => setName(event.target.value)} />
            </label>
          </div>
        ) : null}
        <Button type="submit" variant={run.isPending ? 'outline' : 'default'} disabled={!run.isPending && !canStart}>
          {run.isPending ? 'Cancel' : `Build and evaluate version ${confirmedSeq}`}
        </Button>
      </form>

      <div aria-live="polite" className="space-y-3">
        {run.isPending ? (
          <p className="flex flex-wrap items-center gap-2 text-text-default">
            <StatusPill kind="pending" label="Working" />
            Planning, building and evaluating. This can take several minutes; cancel stops it and its spending.
            <span aria-hidden="true" className="text-text-muted">{elapsedText(elapsedMs)} elapsed</span>
          </p>
        ) : null}
        {cancelled ? (
          <p className="flex items-center gap-2 text-text-default">
            <StatusPill kind="neutral" label="Cancelled" />
            The run was cancelled. Steps it finished are kept, and anything it spent is still charged.
          </p>
        ) : null}
        {run.isError && !cancelled ? <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-destructive">{getErrorMessage(run.error)}</p> : null}
        {run.isSuccess && !run.isPending ? <ReportView report={run.data} /> : null}
      </div>
    </div>
  );
}

function ReportView({ report }: { report: ArchitectReport }) {
  const status = STATUS[report.status];
  const { evaluation } = report;
  return (
    <section aria-label="Architect report" className="space-y-3 rounded-lg border border-border-subtle p-4">
      <div className="flex flex-wrap items-center gap-3">
        <StatusPill kind={status.kind} label={status.label} />
        {report.manifestHash ? (
          <Link href={`/app/editor/${encodeURIComponent(report.manifestHash)}`} className="text-brand hover:underline">Open the built agent</Link>
        ) : null}
      </div>

      <ol className="space-y-2" aria-label="Steps">
        {report.steps.map((step) => {
          const outcome = STEP_STATUS[step.outcome];
          return (
            <li key={step.decisionId} className="flex flex-wrap items-start gap-2">
              <span className="w-16 shrink-0 font-medium text-text-strong">{STEP_LABEL[step.step]}</span>
              <StatusPill kind={outcome.kind} label={outcome.label} />
              <span className="min-w-0 flex-1 text-text-default">{step.detail}</span>
            </li>
          );
        })}
      </ol>

      {report.status === 'awaiting-grants' ? (
        <div role="note" className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-text-default">
          <p>
            The build asks for access that a person must decide first: someone with the approver or admin role, other than whoever made the
            build. Decide it under <a href={`#${INTENT_BUILDS_SECTION_ID}`} className="text-brand hover:underline">Builds</a>, then build and
            evaluate again; the build is reused.
          </p>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            {report.pendingGrants.map((grant) => <li key={grant.id}><span className="font-mono">{grant.access}</span> {grant.resource}: <span className="text-text-muted">{grant.reason}</span></li>)}
          </ul>
        </div>
      ) : null}

      {evaluation ? (
        <div className="space-y-2">
          <h4 className="text-xs font-medium text-text-strong">Evaluation on the dev cases</h4>
          <p className="text-text-default">
            {evaluation.passed} of {evaluation.cases} passed ({percent(evaluation.passRate)}), for {usd(evaluation.costUsd)} of a {usd(evaluation.capUsd)} cap.
            {evaluation.cases < evaluation.totalCases ? ` The first ${evaluation.cases} of ${evaluation.totalCases} cases were run.` : ''}
          </p>
          {evaluation.stoppedReason ? <p className="text-warning">Stopped early: {evaluation.stoppedReason}. Cases not run count as not passed.</p> : null}
          <ul className="space-y-2">
            {evaluation.results.map((result, index) => {
              const caseStatus = CASE_STATUS[result.status];
              return (
                <li key={result.caseId} className="rounded border border-border-subtle p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-text-strong">Case {index + 1}</span>
                    <StatusPill kind={caseStatus.kind} label={caseStatus.label} />
                    <span className="text-text-muted">{usd(result.costUsd)} of {usd(result.budgetUsd)}</span>
                  </div>
                  <p className="mt-1 text-text-default">{result.reason}</p>
                  {result.missing.length > 0 ? <p className="text-xs text-text-muted">Unmet: {result.missing.join(', ')}</p> : null}
                  {result.executionIds.length > 0 ? (
                    <p className="mt-1 flex flex-wrap gap-3 text-xs">
                      {result.executionIds.map((executionId, attempt) => (
                        <Link key={executionId} href={`/app/executions/${encodeURIComponent(executionId)}`} className="text-brand hover:underline">
                          Open attempt {attempt + 1}
                        </Link>
                      ))}
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
