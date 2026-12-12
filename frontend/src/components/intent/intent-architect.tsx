'use client';

import * as React from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { architectApi, intentApi, projectApi, type ArchitectReport, type ArchitectRun } from '@/lib/api';
import { getErrorMessage } from '@/lib/errors';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ThemedSelect } from '@/components/brand/themed-select';
import { StatusPill, type StatusKind } from '@/components/brand/status-pill';

const ELAPSED_TICK_MS = 1_000;
/** How often a run that has not ended is read again: often enough to feel live, rare enough to cost nothing. */
const RUN_POLL_MS = 1_500;
/** Id of the page section where a build's access requests are decided. */
export const INTENT_BUILDS_SECTION_ID = 'intent-builds';

type Step = ArchitectReport['steps'][number];
type CaseResult = NonNullable<ArchitectReport['evaluation']>['results'][number];

const STATUS: Record<ArchitectReport['status'], { kind: StatusKind; label: string }> = {
  built: { kind: 'active', label: 'Built and evaluated' },
  'awaiting-grants': { kind: 'warning', label: 'Waiting for access decisions' },
  failed: { kind: 'error', label: 'Failed' },
  cancelled: { kind: 'neutral', label: 'Cancelled' },
};
const STEP_LABEL: Record<Step['step'], string> = {
  plan: 'Plan',
  build: 'Build',
  grants: 'Access',
  evaluate: 'Evaluate',
};
/** What the run is doing while a step is under way. */
const STEP_ACTIVITY: Record<Step['step'], string> = {
  plan: 'Planning the agents',
  build: 'Building the plan',
  grants: 'Checking the access the build asks for',
  evaluate: 'Evaluating the dev cases',
};
const STEP_STATUS: Record<Step['outcome'], { kind: StatusKind; label: string }> = {
  done: { kind: 'active', label: 'Done' },
  reused: { kind: 'neutral', label: 'Already done' },
  waiting: { kind: 'warning', label: 'Waiting' },
  failed: { kind: 'error', label: 'Failed' },
  cancelled: { kind: 'neutral', label: 'Cancelled' },
};
const CASE_STATUS: Record<CaseResult['status'], { kind: StatusKind; label: string }> = {
  delivered: { kind: 'active', label: 'Passed' },
  incomplete: { kind: 'warning', label: 'Checks unmet' },
  failed: { kind: 'error', label: 'Run failed' },
};

const usd = (value: number): string => `$${value.toFixed(4)}`;
const percent = (value: number): string => `${(value * 100).toFixed(0)}%`;

function elapsedText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** Whether the run may still change: it is queued, running, or paused for a person. */
function isActive(run: ArchitectRun | null | undefined): boolean {
  return run?.state === 'queued' || run?.state === 'running' || run?.state === 'paused';
}

/**
 * The architect: plans, builds and evaluates the confirmed intent in one
 * run, with each step shown as it was recorded. The run is a server-side
 * job, so it carries on when the page is closed; reopening the page shows
 * the intent's newest run, still going or ended, and the person who started
 * it (or an admin) can cancel it, which stops its spending. It stops for
 * access a person must decide, and points to where that is decided. The
 * first build needs a project; later ones rebuild into the same capability.
 */
export function IntentArchitect({ intentId, workspaceId, confirmedSeq }: { intentId: string; workspaceId: string; confirmedSeq: number }) {
  const qc = useQueryClient();
  const runKey = React.useMemo(() => ['intents', 'architect', intentId] as const, [intentId]);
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
  const latest = useQuery({
    queryKey: runKey,
    queryFn: () => architectApi.latest(intentId),
    refetchInterval: (query) => (isActive(query.state.data) ? RUN_POLL_MS : false),
  });
  const run = latest.data ?? null;
  const active = isActive(run);
  const [projectId, setProjectId] = React.useState('');
  const [name, setName] = React.useState('');
  const chosenProject = projectId || projects.data?.[0]?.id || '';
  const formId = React.useId();

  const start = useMutation({
    mutationFn: () => {
      const trimmed = name.trim();
      return architectApi.start(intentId, {
        ...(firstBuild ? { projectId: chosenProject } : {}),
        ...(trimmed ? { capabilityName: trimmed } : {}),
      });
    },
    onSuccess: (started) => qc.setQueryData(runKey, started),
  });
  const cancel = useMutation({
    mutationFn: (jobId: string) => architectApi.cancel(intentId, jobId),
    onSuccess: (cancelled) => qc.setQueryData(runKey, cancelled),
    // The run may have moved on (or ended) meanwhile; read it again either way.
    onSettled: () => qc.invalidateQueries({ queryKey: runKey }),
  });

  // When a run ends, what it planned and built is shown in the sections below.
  const endedJob = run !== null && !active ? run.jobId : null;
  React.useEffect(() => {
    if (endedJob === null) return;
    void qc.invalidateQueries({ queryKey: ['intents', 'plan', intentId] });
    void qc.invalidateQueries({ queryKey: ['intents', 'builds', intentId] });
  }, [endedJob, intentId, qc]);

  const canStart = !builds.isLoading && !latest.isLoading && !active && !start.isPending && (!firstBuild || Boolean(chosenProject));

  return (
    <div className="space-y-4 text-sm">
      <form
        className="space-y-3"
        aria-describedby={`${formId}-about`}
        onSubmit={(event) => {
          event.preventDefault();
          cancel.reset();
          start.mutate();
        }}
      >
        <p id={`${formId}-about`} className="text-text-muted">
          Plans version {confirmedSeq} unless it is planned, builds it unless it is built, then runs each of its dev cases through the agent
          and has every criterion and non-goal verified.{budgetUsd === undefined ? '' : ` Each case may spend up to ${usd(budgetUsd)}.`} Nothing is released, and any access the
          build asks for waits for a person to decide. The run continues on the server if you leave this page.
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
              <Input value={name} maxLength={200} disabled={active || start.isPending} onChange={(event) => setName(event.target.value)} />
            </label>
          </div>
        ) : null}
        <Button type="submit" disabled={!canStart}>
          {start.isPending ? 'Starting…' : `Build and evaluate version ${confirmedSeq}`}
        </Button>
      </form>

      {start.isError ? <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-destructive">{getErrorMessage(start.error)}</p> : null}
      {latest.isError ? <p role="alert" className="text-destructive">Unable to read the architect&apos;s last run: {getErrorMessage(latest.error)}</p> : null}

      {run ? (
        <RunView
          run={run}
          cancelling={cancel.isPending}
          cancelError={cancel.isError ? getErrorMessage(cancel.error) : null}
          onCancel={() => cancel.mutate(run.jobId)}
        />
      ) : null}
    </div>
  );
}

/** A run as it stands: live progress and a cancel button while it goes, its report once it ended. */
function RunView({ run, cancelling, cancelError, onCancel }: { run: ArchitectRun; cancelling: boolean; cancelError: string | null; onCancel: () => void }) {
  const active = isActive(run);
  return (
    <div className="space-y-3">
      {/* Polite, and only the one-line status: the lists below change on every poll and would be read out again each time. */}
      <div aria-live="polite" className="space-y-2">
        {active ? (
          <RunProgressLine run={run} cancelling={cancelling} onCancel={onCancel} />
        ) : run.state === 'cancelled' ? (
          <p className="flex flex-wrap items-center gap-2 text-text-default">
            <StatusPill kind="neutral" label="Cancelled" />
            The run was cancelled. Steps it finished are kept, and anything it spent is still charged.
          </p>
        ) : run.state === 'failed' || run.state === 'timed-out' ? (
          <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-destructive">
            The run {run.state === 'timed-out' ? 'ran out of time' : 'failed'}{run.error ? `: ${run.error}` : '.'} Steps it finished are kept; start it again to continue.
          </p>
        ) : null}
        {cancelError ? <p role="alert" className="text-destructive">{cancelError}</p> : null}
      </div>
      {run.report ? <ReportView report={run.report} /> : <ProgressView run={run} />}
    </div>
  );
}

/** One line for a run that has not ended: what it is doing, for how long, and a way to stop it. */
function RunProgressLine({ run, cancelling, onCancel }: { run: ArchitectRun; cancelling: boolean; onCancel: () => void }) {
  const since = Date.parse(run.startedAt ?? run.createdAt);
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), ELAPSED_TICK_MS);
    return () => window.clearInterval(timer);
  }, []);
  const { current, cases } = run.progress;
  const activity = run.state === 'queued'
    ? 'Waiting for a free worker'
    : run.state === 'paused'
      ? 'Paused for a person to decide'
      : current === null
        ? 'Working'
        : current === 'evaluate' && cases
          ? `${STEP_ACTIVITY.evaluate}: ${cases.done} of ${cases.total} done`
          : STEP_ACTIVITY[current];
  return (
    <div className="flex flex-wrap items-center gap-2 text-text-default">
      <StatusPill kind={run.state === 'queued' ? 'neutral' : run.state === 'paused' ? 'warning' : 'pending'} label={run.state === 'queued' ? 'Queued' : run.state === 'paused' ? 'Paused' : 'Working'} />
      <span>{activity}.</span>
      <span aria-hidden="true" className="text-text-muted">{elapsedText(now - since)} elapsed</span>
      {cases ? (
        <progress className="h-2 w-32 accent-brand" max={cases.total} value={cases.done} aria-label={`Dev cases evaluated: ${cases.done} of ${cases.total}`} />
      ) : null}
      <Button type="button" variant="outline" size="sm" onClick={onCancel} disabled={cancelling}>
        {cancelling ? 'Cancelling…' : 'Cancel run'}
      </Button>
      <span className="basis-full text-xs text-text-muted">This can take several minutes, and goes on if you leave. Cancelling stops it and its spending.</span>
    </div>
  );
}

/** What a run without a report did so far: its steps and the dev cases it evaluated. */
function ProgressView({ run }: { run: ArchitectRun }) {
  const { steps, results } = run.progress;
  if (steps.length === 0 && results.length === 0) return null;
  return (
    <section aria-label="Architect progress" className="space-y-3 rounded-lg border border-border-subtle p-4">
      <StepList steps={steps} />
      {results.length > 0 ? <CaseList results={results} /> : null}
    </section>
  );
}

function StepList({ steps }: { steps: readonly Step[] }) {
  return (
    <ol className="space-y-2" aria-label="Steps">
      {steps.map((step) => {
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
  );
}

function CaseList({ results }: { results: readonly CaseResult[] }) {
  return (
    <ul className="space-y-2" aria-label="Dev cases">
      {results.map((result, index) => {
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

      <StepList steps={report.steps} />

      {report.status === 'awaiting-grants' ? (
        <div role="note" className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-text-default">
          <p>
            The build asks for access that a person must decide first: someone with the approver or admin role, other than whoever made the
            build. Decide it under <a href={`#${INTENT_BUILDS_SECTION_ID}`} className="font-medium text-text-strong underline underline-offset-2 hover:text-brand">Builds</a>, then build and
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
          <CaseList results={evaluation.results} />
        </div>
      ) : null}
    </section>
  );
}
