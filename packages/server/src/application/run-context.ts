import { z } from 'zod';
import type { CapabilityVersion, Execution } from '@promptsheon/shared';
import type { EvidenceRecord } from '../repos/evidence.js';
import type { TraceRun } from '../repos/trace.js';
import { hashTelemetry } from '../observability/redaction.js';

/**
 * How far a piece of a node's context may be trusted, as the executor
 * recorded it (see `ContextTrust` in the executor's prompt module).
 */
export type RecordedTrust = 'authored' | 'caller' | 'model-output' | 'untrusted';

/**
 * One piece of a node's prompt as recorded when the prompt was assembled.
 * `text` is the piece itself only where a stored value hashes to exactly
 * what the run recorded, so it is provably what the model read; otherwise
 * null, and only the length and hash are known.
 */
export interface RunContextSegment {
  source: string;
  trust: RecordedTrust;
  chars: number;
  hash: string;
  text: string | null;
}

/** One tool call a node made, with the result it got back when that was recorded. */
export interface RunContextToolCall {
  tool: string;
  args: unknown;
  result: unknown;
  resultRecorded: boolean;
}

/** What one node of a run was given: its instructions, its prompt's pieces and its tool results. */
export interface RunContextNode {
  nodeId: string;
  name: string | null;
  /** The node's status in the run; null when the run recorded no result for it. */
  status: string | null;
  /** The system prompt the run's capability version gives the node; null when the version or node is gone. */
  systemPrompt: string | null;
  /** Null when the run recorded no assembled context for the node (it never called a model, or ran before this was recorded). */
  segments: RunContextSegment[] | null;
  toolCalls: RunContextToolCall[];
  /** Whether content a tool result was flagged for entered the node's context. */
  tainted: boolean;
}

/** What one run of a capability received, node by node, from what the run recorded. */
export interface RunContext {
  executionId: string;
  capabilityVersionId: string | null;
  manifestHash: string | null;
  traceRunId: string | null;
  environment: string;
  inputs: unknown;
  nodes: RunContextNode[];
}

/** The stored records a run's context is read from, each scoped to the organization. */
export interface RunContextSources {
  executions: { findByIdInOrg(id: string, organizationId: string): Execution | null };
  versions: { findByIdInOrg(id: string, organizationId: string): CapabilityVersion | null };
  traces: { findByExecutionInOrg(executionId: string, organizationId: string): TraceRun | null };
  evidence: { listByTrace(organizationId: string, traceId: string): EvidenceRecord[] };
}

const ManifestNodesSchema = z.object({
  nodes: z.array(z.object({
    id: z.string(),
    name: z.string().optional(),
    manifest: z.object({ prompt: z.object({ systemPrompt: z.string() }) }),
  })).default([]),
});
const NodeResultsSchema = z.record(z.string(), z.looseObject({
  status: z.string().optional(),
  output: z.string().optional(),
  tainted: z.boolean().optional(),
  toolCalls: z.array(z.looseObject({ tool: z.string(), args: z.unknown() })).optional(),
}));
const SegmentsSchema = z.object({
  segments: z.array(z.object({
    source: z.string(),
    trust: z.enum(['authored', 'caller', 'model-output', 'untrusted']),
    chars: z.number().int().nonnegative(),
    hash: z.string(),
  })),
});

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The stored text a recorded segment names, when one exists; checked against the hash before it is shown. */
function candidateText(source: string, systemPrompt: string | null, inputs: string, outputs: Record<string, { output?: string | undefined }>): string | null {
  if (source === 'system-prompt') return systemPrompt;
  if (source === 'user-input') return inputs;
  if (source.startsWith('upstream:')) return outputs[source.slice('upstream:'.length)]?.output ?? null;
  // A memory's text lives with the agent's memories, not with the run.
  return null;
}

/**
 * What an organization's run `executionId` received: for each node, the
 * system prompt of the capability version it ran, the pieces its prompt was
 * assembled from (system prompt, the caller's input, memories, upstream
 * outputs) with how far each may be trusted, and the tool calls it made with
 * their results. Read only from what the run recorded; null when the
 * organization has no such run.
 */
export function readRunContext(sources: RunContextSources, organizationId: string, executionId: string): RunContext | null {
  const execution = sources.executions.findByIdInOrg(executionId, organizationId);
  if (!execution) return null;
  const version = execution.capabilityVersionId ? sources.versions.findByIdInOrg(execution.capabilityVersionId, organizationId) : null;
  const manifestNodes = version ? ManifestNodesSchema.safeParse(parseJson(version.manifest)).data?.nodes ?? [] : [];
  const results = NodeResultsSchema.safeParse(parseJson(execution.outputs)).data ?? {};
  const trace = sources.traces.findByExecutionInOrg(execution.id, organizationId);
  const assembled = new Map<string, SegmentsSchemaOutput['segments']>();
  for (const event of trace ? sources.evidence.listByTrace(organizationId, trace.id) : []) {
    if (event.eventType !== 'context.assembled' || event.stepId === null) continue;
    const parsed = SegmentsSchema.safeParse(event.payload);
    // A retried node assembles its context again; the last assembly is what its final call read.
    if (parsed.success) assembled.set(event.stepId, parsed.data.segments);
  }

  const nodeIds = [...new Set([...manifestNodes.map((node) => node.id), ...Object.keys(results), ...assembled.keys()])];
  const nodes = nodeIds.map((nodeId): RunContextNode => {
    const declared = manifestNodes.find((node) => node.id === nodeId);
    const result = results[nodeId];
    const systemPrompt = declared?.manifest.prompt.systemPrompt ?? null;
    const segments = assembled.get(nodeId);
    return {
      nodeId,
      name: declared?.name ?? null,
      status: result?.status ?? null,
      systemPrompt,
      segments: segments?.map((segment) => {
        const text = candidateText(segment.source, systemPrompt, execution.inputs, results);
        return { ...segment, text: text !== null && hashTelemetry(text) === segment.hash ? text : null };
      }) ?? null,
      toolCalls: (result?.toolCalls ?? []).map((call) => ({ tool: call.tool, args: call.args, result: call['result'] ?? null, resultRecorded: 'result' in call })),
      tainted: result?.tainted === true,
    };
  });

  return {
    executionId: execution.id,
    capabilityVersionId: execution.capabilityVersionId,
    manifestHash: version?.manifestHash ?? null,
    traceRunId: trace?.id ?? null,
    environment: execution.environment,
    inputs: parseJson(execution.inputs),
    nodes,
  };
}

type SegmentsSchemaOutput = z.infer<typeof SegmentsSchema>;
