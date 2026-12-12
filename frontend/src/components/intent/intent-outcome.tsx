'use client';

import * as React from 'react';
import Link from 'next/link';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CheckCircle2, XCircle } from 'lucide-react';
import { intentApi, type CheckVerdict, type IntentOutcome, type OutcomeAttempt } from '@/lib/api';
import { getErrorMessage } from '@/lib/errors';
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

const STATUS: Record<IntentOutcome['status'], { kind: StatusKind; label: string }> = {
  delivered: { kind: 'active', label: 'Delivered' },
  incomplete: { kind: 'warning', label: 'Incomplete' },
  failed: { kind: 'error', label: 'Failed' },
};

const usd = (value: number): string => `$${value.toFixed(4)}`;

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
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/**
 * Running a task through the agent the confirmed intent was built into: the
 * Steward runs it, has every acceptance criterion and non-goal verified, and
 * revises within the intent's budget. Shows what came out, attempt by
 * attempt, with the verifier's evidence for each check.
 */
export function IntentOutcomeRunner({ intentId, confirmedSeq }: { intentId: string; confirmedSeq: number }) {
  const versions = useQuery({ queryKey: ['intents', 'versions', intentId], queryFn: () => intentApi.versions(intentId) });
  const builds = useQuery({ queryKey: ['intents', 'builds', intentId], queryFn: () => intentApi.builds(intentId) });
  const spec = versions.data?.find((version) => version.seq === confirmedSeq)?.spec;
  const built = builds.data?.some((build) => build.current && build.seq === confirmedSeq) ?? false;

  if (versions.isError) return <QueryError message={versions.error} onRetry={() => void versions.refetch()} />;
  if (!spec || builds.isLoading) return <p className="text-sm text-text-muted" role="status">Loading…</p>;
  if (!built) return <p className="text-sm text-text-muted">Build version {confirmedSeq} above to run tasks with it.</p>;
  return (
    <Runner
      intentId={intentId}
      channels={spec.inputs}
      checks={spec.criteria.length + spec.nonGoals.length}
      budgetUsd={spec.budget.maxCostUsdPerRun}
    />
  );
}

function Runner({ intentId, channels, checks, budgetUsd }: { intentId: string; channels: InputChannel[]; checks: number; budgetUsd: number }) {
  const [json, setJson] = React.useState('{\n  \n}');
  const [fields, setFields] = React.useState<Record<string, string>>({});
  const [startedAt, setStartedAt] = React.useState<number | null>(null);
  const [elapsedMs, setElapsedMs] = React.useState(0);
  const [cancelRequested, setCancelRequested] = React.useState(false);
  const controller = React.useRef<AbortController | null>(null);
  const formId = React.useId();

  const parsed: Parsed = channels.length > 0
    ? withinLimit(Object.fromEntries(channels.map((channel) => [channel.name, fields[channel.name] ?? ''])))
    : parseJsonInputs(json);

  const run = useMutation({
    mutationFn: (inputs: Record<string, unknown>) => {
      controller.current?.abort();
      const current = new AbortController();
      controller.current = current;
      return intentApi.deliverOutcome(intentId, inputs, current.signal);
    },
    onSettled: () => setStartedAt(null),
  });
  const cancelled = run.isError && cancelRequested;

  // A task left running when the page goes away is cancelled, so the server stops spending on it.
  React.useEffect(() => () => controller.current?.abort(), []);

  React.useEffect(() => {
    if (startedAt === null) return undefined;
    const tick = () => setElapsedMs(Date.now() - startedAt);
    const timer = window.setInterval(tick, ELAPSED_TICK_MS);
    return () => window.clearInterval(timer);
  }, [startedAt]);

  const start = () => {
    if (!parsed.ok) return;
    setElapsedMs(0);
    setCancelRequested(false);
    setStartedAt(Date.now());
    run.mutate(parsed.inputs);
  };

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
          } else {
            start();
          }
        }}
      >
        <p id={`${formId}-about`} className="text-text-muted">
          The agent runs on these inputs, then a separate verifier checks each of the {checks} acceptance criteria and non-goals against the result.
          Unmet checks are sent back for up to {MAX_ATTEMPTS} attempts, all within the intent&apos;s budget of {usd(budgetUsd)} per run.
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
                  disabled={run.isPending}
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
              disabled={run.isPending}
              className="font-mono text-xs"
              aria-invalid={!parsed.ok}
              aria-describedby={`${formId}-json-error`}
              onChange={(event) => setJson(event.target.value)}
            />
            <p id={`${formId}-json-error`} className="text-xs text-destructive">{parsed.ok ? '' : parsed.error}</p>
          </div>
        )}
        {channels.length > 0 && !parsed.ok ? <p role="alert" className="text-xs text-destructive">{parsed.error}</p> : null}
        <Button type="submit" variant={run.isPending ? 'outline' : 'default'} disabled={!run.isPending && !parsed.ok}>
          {run.isPending ? 'Cancel task' : 'Run task'}
        </Button>
      </form>

      <div aria-live="polite" className="space-y-3">
        {run.isPending ? (
          <p className="flex flex-wrap items-center gap-2 text-text-default">
            <StatusPill kind="pending" label="Running" />
            Running and verifying. This can take a few minutes; cancel stops it and its spending.
            <span aria-hidden="true" className="text-text-muted">{elapsedText(elapsedMs)} elapsed</span>
          </p>
        ) : null}
        {cancelled ? (
          <p className="flex items-center gap-2 text-text-default">
            <StatusPill kind="neutral" label="Cancelled" />
            The task was cancelled. Anything it spent before stopping is still charged.
          </p>
        ) : null}
        {run.isError && !cancelled ? <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-destructive">{getErrorMessage(run.error)}</p> : null}
        {run.isSuccess && !run.isPending ? <OutcomeView outcome={run.data} /> : null}
      </div>
    </div>
  );
}

function OutcomeView({ outcome }: { outcome: IntentOutcome }) {
  const status = STATUS[outcome.status];
  const lastAttempt = outcome.attempts.at(-1)?.attempt;
  return (
    <section aria-label="Outcome" className="space-y-3 rounded-lg border border-border-subtle p-4">
      <div className="flex flex-wrap items-center gap-3">
        <StatusPill kind={status.kind} label={status.label} />
        <span className="text-text-default">{outcome.reason}</span>
      </div>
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
          <h4 className="text-xs font-medium text-text-strong">What is missing</h4>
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
        {attempt.verdicts.length > 0 ? `, ${met} of ${attempt.verdicts.length} checks met` : ', not verified'}
        {` · ${usd(attempt.runCostUsd + attempt.verifyCostUsd)} (run ${usd(attempt.runCostUsd)}, verification ${usd(attempt.verifyCostUsd)})`}
      </summary>
      <p className="mt-2 text-xs">
        <Link href={`/app/executions/${encodeURIComponent(attempt.executionId)}`} className="text-brand hover:underline">Open the run</Link>
      </p>
      {attempt.verdicts.length > 0 ? <VerdictList verdicts={attempt.verdicts} /> : null}
    </details>
  );
}

function VerdictList({ verdicts }: { verdicts: CheckVerdict[] }) {
  return (
    <ul className="mt-2 space-y-2">
      {verdicts.map((verdict) => (
        <li key={verdict.id} className="flex gap-2">
          {verdict.met
            ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
            : <XCircle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />}
          <div>
            <p className="text-text-default">
              <span className="font-medium">{verdict.met ? 'Met' : 'Not met'}</span>
              {' · '}
              <span className="text-text-muted">{verdict.kind === 'non-goal' ? 'Non-goal (must not happen)' : 'Criterion'}</span>
              {': '}
              {verdict.statement}
            </p>
            <p className="text-xs text-text-muted">Verifier: {verdict.evidence}</p>
          </div>
        </li>
      ))}
    </ul>
  );
}
