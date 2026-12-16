'use client';

import { useParams } from 'next/navigation';
import { useState } from 'react';
import Link from 'next/link';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, AlertCircle, Beaker, Clock, Cpu, Coins, GitBranch, Radio, type LucideIcon } from 'lucide-react';
import { useRequireSession } from '@/hooks/use-session';
import { TRACE_SCORE_PAGE_SIZE, executionApi, traceApi, traceScoreApi, type EvidenceRecord, type TraceScore, type TraceSpan } from '@/lib/api';
import { nodeOutputs } from '@/lib/run-output';
import { Button } from '@/components/ui/button';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { HashChip } from '@/components/brand/hash-chip';
import { StatusPill, type StatusKind } from '@/components/brand/status-pill';
import { EmptyState } from '@/components/brand/empty-state';
import { QueryError } from '@/components/brand/query-error';
import { formatUsd } from '@/lib/utils';
import { formatSpanCost, spanCostShare, spanCosts, traceRunTitle, type SpanCosts } from '@/lib/trace-run';

export default function TraceDetailPage() {
  const session = useRequireSession();
  const params = useParams<{ id: string }>();
  const id = params?.id ?? '';
  const qc = useQueryClient();
  const [scorePage, setScorePage] = useState(1);

  const trace = useQuery({
    queryKey: ['trace', id],
    queryFn: () => traceApi.get(id),
    enabled: Boolean(session && id),
  });
  const scores = useQuery({
    queryKey: ['trace-scores', id, scorePage],
    queryFn: () => traceScoreApi.list(id, scorePage),
    enabled: Boolean(session && id),
    placeholderData: keepPreviousData,
  });
  const evidence = useQuery({
    queryKey: ['trace-evidence', id],
    queryFn: () => traceApi.evidence(id),
    enabled: Boolean(session && id),
  });
  // The run this trace recorded holds the agent's answer; the trace itself keeps only spans and evidence.
  const executionId = trace.data?.run.executionId ?? null;
  const execution = useQuery({
    queryKey: ['execution', executionId],
    queryFn: () => executionApi.get(executionId ?? '').then((r) => r.data),
    enabled: Boolean(session && executionId),
    retry: false,
  });
  const autoEval = useMutation({
    mutationFn: () => traceScoreApi.autoEval(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['trace-scores', id] }),
  });

  if (!session) return null;
  const data = trace.data;

  if (trace.isError) {
    return <QueryError message={trace.error} onRetry={() => void trace.refetch()} />;
  }

  if (!data) {
    return (
      <div className="space-y-6">
        <BackLink />
        <EmptyState
          icon={AlertCircle}
          title="Trace not available"
          description={`No trace found for ${id.slice(0, 16)}.`}
        />
      </div>
    );
  }

  const { run, spans } = data;
  const startedMs = Date.parse(run.startTime);
  const durationMs = run.endTime
    ? Math.max(0, Date.parse(run.endTime) - startedMs)
    : null;

  // Build span tree: top-level spans are root nodes; everything
  // else hangs under its parentSpanId.
  const childrenByParent = new Map<string | null, TraceSpan[]>();
  for (const s of spans) {
    const arr = childrenByParent.get(s.parentSpanId) ?? [];
    arr.push(s);
    childrenByParent.set(s.parentSpanId, arr);
  }
  const roots = childrenByParent.get(null) ?? [];
  const sortByStart = (a: TraceSpan, b: TraceSpan) =>
    Date.parse(a.startTime) - Date.parse(b.startTime);
  roots.sort(sortByStart);
  for (const arr of childrenByParent.values()) arr.sort(sortByStart);
  const costs = spanCosts(spans);

  return (
    <div className="space-y-6">
      <BackLink />

      <div>
        <div className="text-xs uppercase tracking-wider text-text-subtle">Trace</div>
        <h1 className="mt-1 flex items-baseline gap-3 text-2xl font-semibold text-text-strong">
          <span>{traceRunTitle(run)}</span>
          <StatusPill
            kind={run.status === 'success' ? 'active' : run.status === 'error' ? 'error' : 'review'}
            label={run.status}
          />
          <span className="text-xs text-text-subtle">{run.environment}</span>
        </h1>
        <p className="mt-1 text-sm text-text-muted">
          Started {new Date(run.startTime).toLocaleString()}
          {run.endTime ? ` · ended ${new Date(run.endTime).toLocaleString()}` : ' · still running'}
          {run.capability ? <> · <span className="font-mono text-xs">{run.name}</span></> : null}
        </p>
        {run.capability ? (
          <Link href={`/app/capabilities/${encodeURIComponent(run.capability.id)}`} className="mt-1 inline-block text-xs text-brand-highlight hover:underline">
            Open {run.capability.name}
          </Link>
        ) : null}
      </div>

      <Surface padded={false}>
        <SurfaceHeader className="px-5 pt-5" title="Run summary" />
        <dl className="grid grid-cols-2 gap-x-6 gap-y-3 px-5 pb-5 text-sm md:grid-cols-4">
          <SummaryCell label="Duration" value={durationMs === null ? 'Running' : `${durationMs} ms`} Icon={Clock} />
          <SummaryCell label="Tokens" value={run.totalTokens.toLocaleString()} Icon={Cpu} />
          <SummaryCell label="Cost" value={formatUsd(run.totalCostUsd)} Icon={Coins} />
          <SummaryCell label="Spans" value={String(spans.length)} Icon={GitBranch} />
        </dl>
        {run.executionId && (
          <div className="flex flex-wrap items-center gap-3 border-t border-border-subtle px-5 py-3 text-xs text-text-muted">
            <span>Run <HashChip hash={run.executionId} length={24} /></span>
            <Button asChild size="sm" variant="outline">
              <Link href={`/app/executions/${encodeURIComponent(run.executionId)}`}>Open run</Link>
            </Button>
          </div>
        )}
      </Surface>

      {run.executionId ? (
        <Surface padded={false}>
          <SurfaceHeader className="px-5 pt-5" title="Answer" description="What each node of the run returned." />
          <div className="px-5 pb-5">
            {execution.isError ? (
              <QueryError message={execution.error} onRetry={() => void execution.refetch()} />
            ) : execution.isPending ? (
              <p className="text-sm text-text-muted">Loading the run&apos;s answer…</p>
            ) : (
              <RunAnswer outputs={execution.data.outputs} error={execution.data.error} />
            )}
          </div>
        </Surface>
      ) : null}

      <Surface padded={false}>
        <SurfaceHeader
          className="px-5 pt-5"
          title="Execution evidence"
          description={`${evidence.data?.total ?? 0} immutable decision record(s), redacted before storage.`}
        />
        {evidence.isError ? (
          <QueryError message={evidence.error} onRetry={() => void evidence.refetch()} />
        ) : evidence.data && evidence.data.items.length > 0 ? (
          <ul className="divide-y divide-border-subtle">
            {evidence.data.items.map((item) => <EvidenceRow key={item.id} item={item} />)}
          </ul>
        ) : (
          <EmptyState
            className="m-5 border-0 bg-transparent shadow-none p-12"
            icon={Radio}
            title="No execution evidence yet"
            description="Decision records appear here as the execution runs. Sensitive values are redacted at ingestion."
          />
        )}
      </Surface>

      <Surface padded={false}>
        <SurfaceHeader
          className="px-5 pt-5"
          title="Span tree"
          description={`${roots.length} root span(s). Each span's cost is shown with its share of the run's span cost.`}
        />
        <ul className="px-5 pb-5">
          {roots.map((s) => (
            <SpanNode key={s.id} span={s} childrenByParent={childrenByParent} depth={0} costs={costs} />
          ))}
        </ul>
      </Surface>

      <Surface padded={false}>
        <SurfaceHeader
          className="px-5 pt-5"
          title="Eval scores"
          description={`${scores.data?.total ?? 0} score(s) from built-in + registered evaluators.`}
          actions={
            <Button
              size="sm"
              variant="ghost"
              onClick={() => autoEval.mutate()}
              disabled={autoEval.isPending}
            >
              <Beaker className="mr-1.5 h-3.5 w-3.5" />
              {autoEval.isPending ? 'Running…' : 'Run auto-eval'}
            </Button>
          }
        />
        {scores.isError ? (
          <QueryError message={scores.error} onRetry={() => void scores.refetch()} />
        ) : scores.data && scores.data.items.length > 0 ? (
          <ul className="divide-y divide-border-subtle">
            {scores.data.items.map((s) => (
              <ScoreRow key={s.id} score={s} />
            ))}
          </ul>
        ) : null}
        {scores.data && scores.data.total > TRACE_SCORE_PAGE_SIZE ? (
          <nav aria-label="Score pages" className="flex items-center justify-between border-t border-border-subtle px-5 py-3 text-sm text-text-muted">
            <span>
              Page {scorePage} of {Math.ceil(scores.data.total / TRACE_SCORE_PAGE_SIZE)}
            </span>
            <span className="flex gap-2">
              <Button size="sm" variant="ghost" onClick={() => setScorePage((p) => p - 1)} disabled={scorePage === 1}>
                Previous
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setScorePage((p) => p + 1)}
                disabled={scorePage * TRACE_SCORE_PAGE_SIZE >= scores.data.total}
              >
                Next
              </Button>
            </span>
          </nav>
        ) : null}
        {scores.isError || (scores.data && scores.data.items.length > 0) ? null : (
          <EmptyState
            className="m-5 border-0 bg-transparent shadow-none p-12"
            icon={Beaker}
            title="No eval scores yet"
            description="Click 'Run auto-eval' to compute latency, error rate, output shape, and cost thresholds against this trace."
          />
        )}
      </Surface>
    </div>
  );
}

/** Events that mean a run lost information or was stopped by a watchdog, shown as warnings. */
const WARNING_EVIDENCE = new Set(['context.lost', 'watchdog.tripped', 'secret.leaked', 'error.observed']);

function evidenceStatus(eventType: string): StatusKind {
  if (eventType.endsWith('failed')) return 'error';
  return WARNING_EVIDENCE.has(eventType) ? 'warning' : 'active';
}

function EvidenceRow({ item }: { item: EvidenceRecord }) {
  return (
    <li className="px-5 py-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <StatusPill kind={evidenceStatus(item.eventType)} label={item.eventType} />
        {item.stepId && <span className="font-mono text-xs text-text-muted">step:{item.stepId}</span>}
        <time className="ml-auto text-xs text-text-subtle" dateTime={item.occurredAt}>
          {new Date(item.occurredAt).toLocaleTimeString()}
        </time>
      </div>
      <details className="mt-2">
        <summary className="cursor-pointer text-xs text-text-muted hover:text-text-default">redacted payload</summary>
        <pre tabIndex={0} className="mt-1 max-h-40 overflow-auto rounded-md bg-surface-0 p-2 font-mono text-[11px] leading-relaxed text-text-default">
          {JSON.stringify(item.payload, null, 2)}
        </pre>
      </details>
    </li>
  );
}

function ScoreRow({ score }: { score: TraceScore }) {
  const status: 'active' | 'review' | 'error' =
    score.label === 'pass' || score.label === 'clean' || score.label === 'complete' || score.label === 'within_budget'
      ? 'active'
      : score.label === 'fail' || score.label === 'high' || score.label === 'over_budget' || score.label === 'invalid' || score.label === 'missing_fields'
        ? 'review'
        : 'error';
  return (
    <li className="flex items-start gap-3 px-5 py-3 text-sm">
      <StatusPill kind={status} label={score.label ?? 'unknown'} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="font-mono text-xs text-text-muted">{score.evaluator}</span>
          <span className="text-text-subtle">·</span>
          <span className="font-medium text-text-strong">{score.name}</span>
        </div>
        {score.rationale && (
          <p className="mt-0.5 text-xs text-text-muted">{score.rationale}</p>
        )}
      </div>
      <div className="font-mono text-xs text-text-default">
        {score.value === null || score.value === undefined ? '—' : score.value}
      </div>
    </li>
  );
}

function SpanNode({
  span,
  childrenByParent,
  depth,
  costs,
}: {
  span: TraceSpan;
  /** Every span of the run keyed by its parent, so spans at any depth are shown. */
  childrenByParent: ReadonlyMap<string | null, TraceSpan[]>;
  depth: number;
  /** The run's span cost, so each span shows its share, and which span cost the most. */
  costs: SpanCosts;
}) {
  const mostExpensive = costs.mostExpensiveId === span.id;
  const nestedSpans = childrenByParent.get(span.id) ?? [];
  const startMs = Date.parse(span.startTime);
  const ms = span.endTime
    ? Math.max(0, Date.parse(span.endTime) - startMs)
    : null;
  return (
    <li>
      <div
        className="flex items-start gap-3 border-l border-border-subtle py-2 pr-3"
        style={{ paddingLeft: depth * 18 + 8 }}
      >
      <span
        className="mt-0.5 inline-block size-2 shrink-0 rounded-full bg-brand"
        aria-hidden="true"
      />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="font-mono text-sm text-text-strong">{span.name}</span>
            <span className="rounded-full bg-surface-2 px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-text-muted">
              {span.kind}
            </span>
            <span className="text-xs text-text-subtle">
              {ms === null ? 'Running' : `${ms} ms`}
            </span>
            {span.model && (
              <span className="text-xs text-text-muted">· {span.model}</span>
            )}
            {typeof span.totalTokens === 'number' && span.totalTokens > 0 && (
              <span className="text-xs text-text-muted">· {span.totalTokens.toLocaleString()} tokens</span>
            )}
            {typeof span.costUsd === 'number' && span.costUsd > 0 && (
              <span className="text-xs text-text-muted">
                · {formatSpanCost(span.costUsd)} ({spanCostShare(span.costUsd, costs.total)} of run)
              </span>
            )}
            {mostExpensive && (
              <span className="inline-flex items-center gap-1 rounded-full bg-warning/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-text-strong ring-1 ring-inset ring-warning/40">
                <Coins className="h-3 w-3" aria-hidden="true" />Most expensive
              </span>
            )}
          </div>
          {span.inputText && (
            <details className="mt-1 text-xs">
              <summary className="cursor-pointer text-text-muted hover:text-text-default">
                input
              </summary>
              <pre tabIndex={0} className="mt-1 max-h-40 overflow-auto rounded-md bg-surface-0 p-2 font-mono text-[11px] leading-relaxed text-text-default">
                {span.inputText}
              </pre>
            </details>
          )}
          {span.outputText && (
            <details className="mt-1 text-xs">
              <summary className="cursor-pointer text-text-muted hover:text-text-default">
                output
              </summary>
              <pre tabIndex={0} className="mt-1 max-h-40 overflow-auto rounded-md bg-surface-0 p-2 font-mono text-[11px] leading-relaxed text-text-default">
                {span.outputText}
              </pre>
            </details>
          )}
        </div>
      </div>
      {nestedSpans.length > 0 && (
        <ul>
          {nestedSpans.map((c) => (
            <SpanNode key={c.id} span={c} childrenByParent={childrenByParent} depth={depth + 1} costs={costs} />
          ))}
        </ul>
      )}
    </li>
  );
}

/** Each node's output text, or why there is none. */
function RunAnswer({ outputs, error }: { outputs: string; error: string }) {
  const answers = nodeOutputs(outputs);
  return (
    <div className="space-y-3">
      {error ? <p role="alert" className="text-sm text-destructive">The run failed: {error}</p> : null}
      {answers.length === 0 ? (
        !error && <p className="text-sm text-text-muted">The run recorded no output.</p>
      ) : (
        <dl className="space-y-3">
          {answers.map((answer) => (
            <div key={answer.nodeId}>
              <dt className="font-mono text-xs text-text-muted">{answer.nodeId}</dt>
              <dd>
                <pre tabIndex={0} className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap rounded-md bg-surface-0 p-3 font-mono text-xs leading-relaxed text-text-default">
                  {answer.output}
                </pre>
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

function SummaryCell({ label, value, Icon }: { label: string; value: string; Icon: LucideIcon }) {
  return (
    <div>
      <dt className="text-xs uppercase tracking-wider text-text-subtle">{label}</dt>
      <dd className="mt-1 flex items-center gap-1 font-mono text-text-strong">
        <Icon className="h-3 w-3" aria-hidden="true" />
        {value}
      </dd>
    </div>
  );
}

function BackLink() {
  return (
    <div>
      <Link
        href="/app/traces"
        className="inline-flex items-center gap-1 text-xs text-text-muted hover:text-text-default"
      >
        <ArrowLeft className="h-3 w-3" /> Back to traces
      </Link>
    </div>
  );
}
