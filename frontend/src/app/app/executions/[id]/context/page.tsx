'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { runContextApi, type RunContext } from '@/lib/api';
import { useRequireSession } from '@/hooks/use-session';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { QueryError } from '@/components/brand/query-error';
import { StatusPill, statusKindOf, type StatusKind } from '@/components/brand/status-pill';

type ContextNode = RunContext['nodes'][number];
type Segment = NonNullable<ContextNode['segments']>[number];

const TRUST: Record<Segment['trust'], { kind: StatusKind; label: string }> = {
  authored: { kind: 'active', label: 'Written by the agent\'s owner' },
  caller: { kind: 'pending', label: 'Sent with the run request' },
  'model-output': { kind: 'neutral', label: 'Written by a model' },
  untrusted: { kind: 'warning', label: 'Untrusted: from a node that read flagged content' },
};

/** Plain words for where a piece of a prompt came from. */
function describeSource(source: string): string {
  if (source === 'system-prompt') return 'System prompt';
  if (source === 'user-input') return 'Run inputs';
  if (source.startsWith('setting:')) return `Setting: ${source.slice('setting:'.length)}`;
  if (source.startsWith('memory:')) return `Memory ${source.slice('memory:'.length)} of an earlier run`;
  if (source.startsWith('upstream:')) return `Output of node ${source.slice('upstream:'.length)}`;
  return source;
}

/** Tools through which a run reads the organization's knowledge base; their results are what it retrieved. */
const isKnowledgeTool = (tool: string): boolean => tool.startsWith('knowledge.');

function Json({ value, label }: { value: unknown; label: string }) {
  return (
    <pre tabIndex={0} aria-label={label} className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap rounded bg-surface-2 p-2 font-mono text-xs text-text-default">
      {typeof value === 'string' ? value : JSON.stringify(value, null, 2)}
    </pre>
  );
}

/**
 * The context inspector: what one run actually received, node by node. Each
 * piece of a node's prompt is shown as the run recorded it, with how far it
 * may be trusted; its text is shown only where a stored value matches the
 * recorded hash, so nothing shown is a guess. Tool results, knowledge
 * retrieved through knowledge tools included, follow.
 */
export default function RunContextPage() {
  const session = useRequireSession();
  const { id } = useParams<{ id: string }>();
  const context = useQuery({ queryKey: ['execution', id, 'context'], queryFn: () => runContextApi.get(id), enabled: Boolean(session && id), retry: false });

  if (!session) return null;
  return (
    <div className="space-y-6">
      <Link href={`/app/executions/${encodeURIComponent(id)}`} className="inline-flex items-center gap-1 text-xs text-text-muted hover:text-text-default">
        <ArrowLeft className="size-3" aria-hidden="true" /> Back to the run
      </Link>
      <PageHeader
        eyebrow="Context inspector"
        title="What this run received"
        subtitle="Every piece each node's model read, in the order it read them, and what its tools returned. Only what the run recorded is shown."
      />
      {context.isError ? <QueryError message={context.error} onRetry={() => void context.refetch()} /> : null}
      {context.isLoading ? <p className="text-sm text-text-muted" role="status">Loading what the run received…</p> : null}
      {context.data ? <ContextView context={context.data} /> : null}
    </div>
  );
}

function ContextView({ context }: { context: RunContext }) {
  return (
    <>
      <Surface>
        <SurfaceHeader title="Run inputs" description={`Environment ${context.environment}.`} />
        <Json value={context.inputs} label="Run inputs" />
        <p className="mt-3 flex flex-wrap gap-4 text-xs">
          {context.manifestHash ? <Link href={`/app/editor/${encodeURIComponent(context.manifestHash)}`} className="text-brand underline underline-offset-2">Open the agent that ran</Link> : null}
          {context.traceRunId ? <Link href={`/app/traces/${encodeURIComponent(context.traceRunId)}`} className="text-brand underline underline-offset-2">Open the trace</Link> : <span className="text-text-muted">No trace was recorded for this run.</span>}
        </p>
      </Surface>
      {context.nodes.length === 0 ? <p className="text-sm text-text-muted">The run recorded no nodes.</p> : null}
      {context.nodes.map((node) => <NodeContext key={node.nodeId} node={node} />)}
    </>
  );
}

function NodeContext({ node }: { node: ContextNode }) {
  const retrieved = node.toolCalls.filter((call) => isKnowledgeTool(call.tool));
  const otherCalls = node.toolCalls.filter((call) => !isKnowledgeTool(call.tool));
  return (
    <Surface>
      <section aria-label={`Node ${node.name ?? node.nodeId}`} className="space-y-4 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-semibold text-text-strong">{node.name ?? node.nodeId}</h2>
          {node.status ? <StatusPill kind={statusKindOf(node.status)} label={node.status} /> : <span className="text-text-muted">No result recorded</span>}
          {node.tainted ? <StatusPill kind="warning" label="Read flagged content" /> : null}
        </div>

        <div>
          <h3 className="font-medium text-text-strong">Its instructions</h3>
          {node.systemPrompt === null
            ? <p className="text-text-muted">The capability version this run used is no longer available, so its instructions cannot be shown.</p>
            : <Json value={node.systemPrompt} label={`System prompt of ${node.nodeId}`} />}
        </div>

        <div>
          <h3 className="font-medium text-text-strong">What its prompt was built from</h3>
          {node.segments === null ? (
            <p className="text-text-muted">The run recorded no prompt assembly for this node: it did not call a model, or it ran before this was recorded.</p>
          ) : (
            <ol className="mt-1 space-y-2">
              {node.segments.map((segment, index) => {
                const trust = TRUST[segment.trust];
                return (
                  <li key={`${segment.source}:${index}`} className="rounded border border-border-subtle p-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-text-default">{describeSource(segment.source)}</span>
                      <StatusPill kind={trust.kind} label={trust.label} />
                      <span className="text-xs text-text-muted">{segment.chars.toLocaleString()} characters</span>
                    </div>
                    {segment.text === null
                      ? <p className="mt-1 text-xs text-text-muted">Its text is not stored with the run{segment.source.startsWith('memory:') ? '; the agent\'s memory inspector shows what it remembers' : ''}. Recorded hash <span className="font-mono">{segment.hash.slice(0, 16)}</span>.</p>
                      : segment.source === 'system-prompt' ? <p className="mt-1 text-xs text-text-muted">Matches the instructions above.</p> : <Json value={segment.text} label={describeSource(segment.source)} />}
                  </li>
                );
              })}
            </ol>
          )}
        </div>

        <div>
          <h3 className="font-medium text-text-strong">Knowledge it retrieved</h3>
          {retrieved.length === 0 ? <p className="text-text-muted">It retrieved no knowledge.</p> : <ToolCalls calls={retrieved} />}
        </div>
        <div>
          <h3 className="font-medium text-text-strong">Tool results it read</h3>
          {otherCalls.length === 0 ? <p className="text-text-muted">It called no other tools.</p> : <ToolCalls calls={otherCalls} />}
        </div>
      </section>
    </Surface>
  );
}

function ToolCalls({ calls }: { calls: ContextNode['toolCalls'] }) {
  return (
    <ol className="mt-1 space-y-2">
      {calls.map((call, index) => (
        <li key={`${call.tool}:${index}`} className="rounded border border-border-subtle p-3">
          <p className="font-mono text-text-default">{call.tool}</p>
          <details className="mt-1">
            <summary className="cursor-pointer text-xs text-text-muted">What it asked</summary>
            <Json value={call.args} label={`Arguments of ${call.tool} call ${index + 1}`} />
          </details>
          {call.resultRecorded ? <Json value={call.result} label={`Result of ${call.tool} call ${index + 1}`} /> : <p className="mt-1 text-xs text-text-muted">No result was recorded for this call.</p>}
        </li>
      ))}
    </ol>
  );
}
