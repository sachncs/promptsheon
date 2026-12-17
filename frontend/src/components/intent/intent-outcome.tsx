'use client';

import * as React from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, CircleDashed, XCircle } from 'lucide-react';
import { intentApi, outcomeApi, type CheckVerdict, type IntentOutcome, type OutcomeAttempt, type OutcomeRun } from '@/lib/api';
import { getErrorMessage } from '@/lib/errors';
import { missingSettings, quotedList } from '@/lib/intent-settings';
import { taskInputsFromFields } from '@/lib/task-inputs';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { QueryError } from '@/components/brand/query-error';
import { StatusPill, type StatusKind } from '@/components/brand/status-pill';

/** Most attempts the Steward makes at one outcome: the first run and up to two revisions. */
const MAX_ATTEMPTS = 3;
/** Largest task input the server accepts, as JSON. */
const MAX_INPUT_BYTES = 64 * 1024;
const ELAPSED_TICK_MS = 1_000;
/** How often an outcome that has not ended is read again: often enough to feel live, rare enough to cost nothing. */
const RUN_POLL_MS = 1_500;

const STATUS: Record<IntentOutcome['status'], { kind: StatusKind; label: string }> = {
  delivered: { kind: 'active', label: 'Delivered' },
  incomplete: { kind: 'warning', label: 'Incomplete' },
  failed: { kind: 'error', label: 'Failed' },
};

const usd = (value: number): string => `$${value.toFixed(4)}`;
/** The server words reasons to follow a colon; on their own they read as a sentence. */
const sentence = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`;

type InputChannel = { name: string; description: string; format: string };
type Parsed = { ok: true; inputs: Record<string, unknown> } | { ok: false; error: string };

/** Reads the JSON a person typed as task inputs: a JSON object no larger than the server accepts. */
function parseJsonInputs(text: string): Parsed {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: 'The inputs are not valid JSON.' };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, error: 'The inputs must be a JSON object, such as {"question": "…"}.' };
  return withinLimit(Object.fromEntries(Object.entries(value)));
}

function withinLimit(inputs: Record<string, unknown>): Parsed {
  return JSON.stringify(inputs).length > MAX_INPUT_BYTES
    ? { ok: false, error: `The inputs must be at most ${MAX_INPUT_BYTES / 1024} KB as JSON.` }
    : { ok: true, inputs };
}

function elapsedText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/**
 * Running a task through the agent the confirmed intent was built into: the
 * Steward runs it, has every acceptance criterion and non-goal verified, and
 * revises within the intent's budget. The task is a server-side job, so it
 * carries on when the page is closed; reopening the page shows the intent's
 * newest task, still going or ended, and the person who started it (or an
 * admin) can cancel it, which stops its spending. Shows what came out,
 * attempt by attempt, with the verifier's evidence for each check.
 */
export function IntentOutcomeRunner({ intentId, confirmedSeq }: { intentId: string; confirmedSeq: number }) {
  const versions = useQuery({ queryKey: ['intents', 'versions', intentId], queryFn: () => intentApi.versions(intentId) });
  const builds = useQuery({ queryKey: ['intents', 'builds', intentId], queryFn: () => intentApi.builds(intentId) });
  const spec = versions.data?.find((version) => version.seq === confirmedSeq)?.spec;
  // Builds come newest first, so the first current one is the build tasks run.
  const current = builds.data?.find((build) => build.current && build.seq === confirmedSeq);
  const built = current !== undefined;

  if (versions.isError) return <QueryError message={versions.error} onRetry={() => void versions.refetch()} />;
  if (!spec || builds.isLoading) return <p className="text-sm text-text-muted" role="status">Loading…</p>;
  if (!built) return <p className="text-sm text-text-muted">Build version {confirmedSeq} above to run tasks with it.</p>;
  return (
    <Runner
      intentId={intentId}
      channels={spec.inputs}
      checks={spec.criteria.length + spec.nonGoals.length}
      budgetUsd={spec.budget.maxCostUsdPerRun}
      missing={missingSettings(current?.settings ?? [])}
    />
  );
}

/** Whether the outcome may still change: it is queued, running, or paused for a person. */
function isActive(run: OutcomeRun | null | undefined): boolean {
  return run?.state === 'queued' || run?.state === 'running' || run?.state === 'paused';
}

function Runner({ intentId, channels, checks, budgetUsd, missing }: {
  intentId: string;
  channels: InputChannel[];
  checks: number;
  budgetUsd: number;
  /** Settings the build has no value for; the server refuses every task until a new version sets them. */
  missing: readonly string[];
}) {
  const qc = useQueryClient();
  const runKey = React.useMemo(() => ['intents', 'outcome', intentId] as const, [intentId]);
  const [json, setJson] = React.useState('{\n  \n}');
  const [fields, setFields] = React.useState<Record<string, string>>({});
  const formId = React.useId();

  const latest = useQuery({
    queryKey: runKey,
    queryFn: () => outcomeApi.latest(intentId),
    refetchInterval: (query) => (isActive(query.state.data) ? RUN_POLL_MS : false),
  });
  const run = latest.data ?? null;
  const active = isActive(run);

  const parsed: Parsed = channels.length > 0
    ? withinLimit(taskInputsFromFields(channels, fields))
    : parseJsonInputs(json);

  const start = useMutation({
    mutationFn: (inputs: Record<string, unknown>) => outcomeApi.start(intentId, inputs),
    onSuccess: (started) => qc.setQueryData(runKey, started),
  });
  const cancel = useMutation({
    mutationFn: (jobId: string) => outcomeApi.cancel(intentId, jobId),
    onSuccess: (cancelled) => qc.setQueryData(runKey, cancelled),
    // The outcome may have moved on (or ended) meanwhile; read it again either way.
    onSettled: () => qc.invalidateQueries({ queryKey: runKey }),
  });

  const busy = active || start.isPending || latest.isLoading;

  return (
    <div className="space-y-4 text-sm">
      <form
        className="space-y-3"
        aria-describedby={`${formId}-about`}
        onSubmit={(event) => {
          event.preventDefault();
          if (!parsed.ok || busy) return;
          cancel.reset();
          start.mutate(parsed.inputs);
        }}
      >
        <p id={`${formId}-about`} className="text-text-muted">
          The agent runs on these inputs, then a separate verifier checks each of the {checks} acceptance criteria and non-goals against the result.
          Unmet checks are sent back for up to {MAX_ATTEMPTS} attempts, all within the intent&apos;s budget of {usd(budgetUsd)} per run.
          The task continues on the server if you leave this page.
        </p>
        {channels.length > 0 ? (
          channels.map((channel) => {
            const id = `${formId}-input-${channel.name}`;
            return (
              <div key={channel.name} className="space-y-1.5">
                <Label htmlFor={id}>{channel.name}</Label>
                <Textarea
                  id={id}
                  rows={3}
                  value={fields[channel.name] ?? ''}
                  disabled={busy}
                  aria-describedby={`${id}-help`}
                  onChange={(event) => setFields((current) => ({ ...current, [channel.name]: event.target.value }))}
                />
                <p id={`${id}-help`} className="text-xs text-text-muted">
                  {channel.description}{channel.format ? ` Format: ${channel.format}.` : ''}
                </p>
              </div>
            );
          })
        ) : (
          <div className="space-y-1.5">
            <Label htmlFor={`${formId}-json`}>Task inputs, as a JSON object</Label>
            <Textarea
              id={`${formId}-json`}
              rows={5}
              value={json}
              disabled={busy}
              className="font-mono text-xs"
              aria-invalid={!parsed.ok}
              aria-describedby={`${formId}-json-error`}
              onChange={(event) => setJson(event.target.value)}
            />
            <p id={`${formId}-json-error`} className="text-xs text-destructive">{parsed.ok ? '' : parsed.error}</p>
          </div>
        )}
        {channels.length > 0 && !parsed.ok ? <p role="alert" className="text-xs text-destructive">{parsed.error}</p> : null}
        {missing.length > 0 ? (
          <p role="status" className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-warning">
            This build has no value for {quotedList(missing)}, so its tasks are refused before the agent runs. Build a new version above with {missing.length === 1 ? 'that setting' : 'those settings'}.
          </p>
        ) : null}
        <Button type="submit" disabled={busy || !parsed.ok}>
          {start.isPending ? 'Starting…' : 'Run task'}
        </Button>
      </form>

      {start.isError ? <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-destructive">{getErrorMessage(start.error)}</p> : null}
      {latest.isError ? <p role="alert" className="text-destructive">Unable to read the last task: {getErrorMessage(latest.error)}</p> : null}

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

/** An outcome as it stands: live progress and a cancel button while it goes, its result once it ended. */
function RunView({ run, cancelling, cancelError, onCancel }: { run: OutcomeRun; cancelling: boolean; cancelError: string | null; onCancel: () => void }) {
  return (
    <div className="space-y-3">
      {/* Polite, and only the one-line status: the attempts below change on every poll and would be read out again each time. */}
      <div aria-live="polite" className="space-y-2">
        {isActive(run) ? (
          <RunProgressLine run={run} cancelling={cancelling} onCancel={onCancel} />
        ) : run.state === 'cancelled' ? (
          <p className="flex flex-wrap items-center gap-2 text-text-default">
            <StatusPill kind="neutral" label="Cancelled" />
            The task was cancelled. Anything it spent before stopping is still charged.
          </p>
        ) : run.state === 'failed' || run.state === 'timed-out' ? (
          <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-destructive">
            The task {run.state === 'timed-out' ? 'ran out of time' : 'failed'}{run.error ? `: ${run.error}` : '.'}
          </p>
        ) : null}
        {cancelError ? <p role="alert" className="text-destructive">{cancelError}</p> : null}
      </div>
      {run.outcome ? <OutcomeView outcome={run.outcome} /> : <ProgressView run={run} />}
      <details className="rounded border border-border-subtle p-3">
        <summary className="cursor-pointer text-text-default">Inputs of this task</summary>
        <pre tabIndex={0} className="mt-2 max-h-60 overflow-auto rounded bg-surface-2 p-3 font-mono text-xs whitespace-pre-wrap">{JSON.stringify(run.inputs, null, 2)}</pre>
      </details>
    </div>
  );
}

/** One line for an outcome that has not ended: what it is doing, for how long, and a way to stop it. */
function RunProgressLine({ run, cancelling, onCancel }: { run: OutcomeRun; cancelling: boolean; onCancel: () => void }) {
  const since = Date.parse(run.startedAt ?? run.createdAt);
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), ELAPSED_TICK_MS);
    return () => window.clearInterval(timer);
  }, []);
  const { current, maxAttempts, attempts } = run.progress;
  const activity = run.state === 'queued'
    ? 'Waiting for a free worker'
    : run.state === 'paused'
      ? 'Paused for a person to decide'
      : current === null
        ? 'Working'
        : `Attempt ${current.attempt} of up to ${maxAttempts}: ${current.phase === 'run' ? 'running the agent' : 'verifying the result'}`;
  return (
    <div className="flex flex-wrap items-center gap-2 text-text-default">
      <StatusPill kind={run.state === 'queued' ? 'neutral' : run.state === 'paused' ? 'warning' : 'pending'} label={run.state === 'queued' ? 'Queued' : run.state === 'paused' ? 'Paused' : 'Running'} />
      <span>{activity}.</span>
      <span aria-hidden="true" className="text-text-muted">{elapsedText(now - since)} elapsed</span>
      {attempts.length > 0 ? <span className="text-text-muted">{usd(run.progress.spentUsd)} spent so far</span> : null}
      <Button type="button" variant="outline" size="sm" onClick={onCancel} disabled={cancelling}>
        {cancelling ? 'Cancelling…' : 'Cancel task'}
      </Button>
      <span className="basis-full text-xs text-text-muted">This can take a few minutes, and goes on if you leave. Cancelling stops it and its spending.</span>
    </div>
  );
}

/** The attempts of an outcome without a result: how each that ended fared, and where to open its run. */
function ProgressView({ run }: { run: OutcomeRun }) {
  const { attempts } = run.progress;
  if (attempts.length === 0) return null;
  return (
    <section aria-label="Task progress" className="space-y-2 rounded-lg border border-border-subtle p-4">
      <h4 className="text-xs font-medium text-text-strong">Attempts so far</h4>
      <ul className="space-y-2">
        {attempts.map((attempt) => (
          <li key={attempt.executionId} className="flex flex-wrap items-center gap-2">
            <span className="text-text-default">
              Attempt {attempt.attempt}: run {attempt.runStatus}
              {attempt.checks > 0 ? `, ${attempt.met} of ${attempt.checks} checks met` : ', not checked'}
              {` · ${usd(attempt.runCostUsd + attempt.verifyCostUsd)}`}
            </span>
            <Link href={`/app/executions/${encodeURIComponent(attempt.executionId)}`} className="text-xs text-brand hover:underline">Open the run</Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

function OutcomeView({ outcome }: { outcome: IntentOutcome }) {
  const status = STATUS[outcome.status];
  const lastAttempt = outcome.attempts.at(-1)?.attempt;
  return (
    <section aria-label="Outcome" className="space-y-3 rounded-lg border border-border-subtle p-4">
      <div className="flex flex-wrap items-center gap-3">
        <StatusPill kind={status.kind} label={status.label} />
        <span className="text-text-default">{sentence(outcome.reason)}</span>
      </div>
      {outcome.detail ? (
        <details className="rounded border border-border-subtle p-3">
          <summary className="cursor-pointer text-text-default">Error details</summary>
          <pre tabIndex={0} className="mt-2 max-h-60 overflow-auto rounded bg-surface-2 p-3 font-mono text-xs whitespace-pre-wrap break-words">{outcome.detail}</pre>
        </details>
      ) : null}
      <p className="text-text-muted">
        Cost {usd(outcome.costUsd)} of a {usd(outcome.budgetUsd)} budget
        {outcome.costUsd > outcome.budgetUsd ? ' (over budget)' : ''}, over {outcome.attempts.length} attempt{outcome.attempts.length === 1 ? '' : 's'}.
      </p>
      {outcome.output !== null ? (
        <div>
          <h4 className="text-xs font-medium text-text-strong">{outcome.status === 'delivered' ? 'Output' : 'Output of the last attempt (not delivered)'}</h4>
          <pre tabIndex={0} className="mt-1 max-h-80 overflow-auto rounded bg-surface-2 p-3 font-mono text-xs whitespace-pre-wrap">{outcome.output}</pre>
        </div>
      ) : null}
      {outcome.status !== 'delivered' && outcome.missing.length > 0 ? (
        <div>
          <h4 className="text-xs font-medium text-text-strong">
            {outcome.missing.every((verdict) => verdict.checked === false) ? 'Checks not run' : 'What is missing'}
          </h4>
          <VerdictList verdicts={outcome.missing} />
        </div>
      ) : null}
      {outcome.attempts.length > 0 ? (
        <div className="space-y-2">
          <h4 className="text-xs font-medium text-text-strong">Attempts</h4>
          {outcome.attempts.map((attempt) => <AttemptView key={attempt.executionId} attempt={attempt} open={attempt.attempt === lastAttempt} />)}
        </div>
      ) : null}
    </section>
  );
}

function AttemptView({ attempt, open }: { attempt: OutcomeAttempt; open: boolean }) {
  const met = attempt.verdicts.filter((verdict) => verdict.met).length;
  return (
    <details open={open} className="rounded border border-border-subtle p-3">
      <summary className="cursor-pointer text-text-default">
        Attempt {attempt.attempt}: run {attempt.runStatus}
        {attempt.verdicts.length > 0 ? `, ${met} of ${attempt.verdicts.length} checks met` : ', not checked'}
        {` · ${usd(attempt.runCostUsd + attempt.verifyCostUsd)} (run ${usd(attempt.runCostUsd)}, verification ${usd(attempt.verifyCostUsd)})`}
      </summary>
      <p className="mt-2 text-xs">
        <Link href={`/app/executions/${encodeURIComponent(attempt.executionId)}`} className="text-brand hover:underline">Open the run</Link>
      </p>
      {attempt.verdicts.length > 0 ? <VerdictList verdicts={attempt.verdicts} /> : null}
    </details>
  );
}

/** A check as judged: met, judged unmet, or never judged because the run ended first or the verifier failed. */
function verdictState(verdict: CheckVerdict): { label: string; icon: React.ReactNode } {
  if (verdict.met) return { label: 'Met', icon: <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" /> };
  if (verdict.checked === false) return { label: 'Not checked', icon: <CircleDashed className="mt-0.5 size-4 shrink-0 text-text-muted" aria-hidden="true" /> };
  return { label: 'Not met', icon: <XCircle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" /> };
}

function VerdictList({ verdicts }: { verdicts: CheckVerdict[] }) {
  return (
    <ul className="mt-2 space-y-2">
      {verdicts.map((verdict) => {
        const state = verdictState(verdict);
        return (
          <li key={verdict.id} className="flex gap-2">
            {state.icon}
            <div>
              <p className="text-text-default">
                <span className="font-medium">{state.label}</span>
                {' · '}
                <span className="text-text-muted">{verdict.kind === 'non-goal' ? 'Non-goal (must not happen)' : 'Criterion'}</span>
                {': '}
                {verdict.statement}
              </p>
              <p className="text-xs text-text-muted">{verdict.checked === false ? 'Why' : 'Verifier'}: {verdict.evidence}</p>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
