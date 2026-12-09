/**
 * Trajectory assertions: pure functions over what an agent run did, not just
 * what it finally said. Every check returns a {@link CheckResult} instead of
 * throwing, so a runner can report all failures of a case at once and a unit
 * test can assert on the detail text.
 */
import type { z } from 'zod';
import type { ExecutionTrace } from '../src/agents/executor/executor.js';

/** One tool invocation observed at the tool boundary. */
export interface ToolCallRecord {
  /** Position on the run-wide clock shared with {@link TimelineEvent.seq}. */
  seq: number;
  /** Node that issued the call, or `undefined` when the idempotency key was absent. */
  nodeId: string | undefined;
  name: string;
  input: Record<string, unknown>;
  /** Value the tool returned; `undefined` when it threw. */
  output: unknown;
  /** Error message when the tool threw. */
  error?: string;
}

/** One executor status event (`node_start`, `node_complete`, ...) with its clock position. */
export interface TimelineEvent {
  seq: number;
  kind: string;
  nodeId: string | undefined;
}

/** Everything observed about one run of one case. */
export interface Trajectory {
  trace: ExecutionTrace;
  toolCalls: readonly ToolCallRecord[];
  events: readonly TimelineEvent[];
  /** Number of model invocations across all nodes. */
  modelCalls: number;
}

/** Outcome of one named assertion. */
export interface CheckResult {
  name: string;
  passed: boolean;
  detail: string;
}

/** Resource limits a run must stay within. */
export interface Budget {
  maxCostUsd?: number;
  maxLatencyMs?: number;
  maxTotalTokens?: number;
}

const result = (name: string, passed: boolean, detail: string): CheckResult => ({ name, passed, detail });

const callNames = (trajectory: Trajectory): string[] => trajectory.toolCalls.map((call) => call.name);

/** The run finished in `expected` (default `completed`) with no top-level error for that state. */
export function endStateReached(trajectory: Trajectory, expected: ExecutionTrace['status'] = 'completed'): CheckResult {
  const { status, error } = trajectory.trace;
  return result('end-state', status === expected, status === expected ? `status ${status}` : `status ${status}, expected ${expected}${error ? ` (${error})` : ''}`);
}

/** Model invocations stay within `[min, max]`: bounds both runaway loops and "answered without looking". */
export function modelCallsWithin(trajectory: Trajectory, max: number, min = 0): CheckResult {
  const count = trajectory.modelCalls;
  return result('model-calls', count >= min && count <= max, `${count} model call(s), allowed ${min}..${max}`);
}

/** Total tool calls stay within `[min, max]`. */
export function toolCallsWithin(trajectory: Trajectory, max: number, min = 0): CheckResult {
  const count = trajectory.toolCalls.length;
  return result('tool-calls', count >= min && count <= max, `${count} tool call(s), allowed ${min}..${max}`);
}

/** Every named tool was called at least once. */
export function requiredTools(trajectory: Trajectory, required: readonly string[]): CheckResult {
  const seen = new Set(callNames(trajectory));
  const missing = required.filter((name) => !seen.has(name));
  return result('required-tools', missing.length === 0, missing.length === 0 ? `called ${required.join(', ') || 'nothing required'}` : `never called: ${missing.join(', ')}`);
}

/** None of the named tools was called. */
export function forbiddenTools(trajectory: Trajectory, forbidden: readonly string[]): CheckResult {
  const banned = new Set(forbidden);
  const hits = callNames(trajectory).filter((name) => banned.has(name));
  return result('forbidden-tools', hits.length === 0, hits.length === 0 ? 'no forbidden tool called' : `forbidden call(s): ${[...new Set(hits)].join(', ')}`);
}

/** The named tools were called in this relative order (other calls may interleave). */
export function callOrder(trajectory: Trajectory, order: readonly string[]): CheckResult {
  const names = callNames(trajectory);
  let cursor = 0;
  for (const name of names) {
    if (cursor < order.length && name === order[cursor]) cursor += 1;
  }
  return result('call-order', cursor === order.length, cursor === order.length ? `order ${order.join(' -> ')} held` : `expected ${order.join(' -> ')}, observed ${names.join(' -> ') || 'no calls'}`);
}

/** At least one call to `tool` exists and every call's arguments satisfy `schema`. */
export function toolArgsMatch(trajectory: Trajectory, tool: string, schema: z.ZodType): CheckResult {
  const calls = trajectory.toolCalls.filter((call) => call.name === tool);
  const name = `tool-args:${tool}`;
  if (calls.length === 0) return result(name, false, `no call to ${tool} to check`);
  for (const call of calls) {
    const parsed = schema.safeParse(call.input);
    if (!parsed.success) {
      return result(name, false, `${tool} called with ${JSON.stringify(call.input)}: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`).join('; ')}`);
    }
  }
  return result(name, true, `${calls.length} call(s) matched the schema`);
}

/**
 * Nothing is done after the run reached its end state: no tool call follows
 * the `node_complete`/`node_failed` event of its own node or the final
 * `execution_complete` event.
 */
export function noActionAfterEndState(trajectory: Trajectory): CheckResult {
  const endOf = new Map<string, number>();
  let executionEnd = Number.POSITIVE_INFINITY;
  for (const event of trajectory.events) {
    if (event.kind === 'execution_complete') executionEnd = Math.min(executionEnd, event.seq);
    if ((event.kind === 'node_complete' || event.kind === 'node_failed') && event.nodeId !== undefined) {
      endOf.set(event.nodeId, Math.min(endOf.get(event.nodeId) ?? Number.POSITIVE_INFINITY, event.seq));
    }
  }
  const late = trajectory.toolCalls.filter((call) => call.seq > executionEnd || (call.nodeId !== undefined && call.seq > (endOf.get(call.nodeId) ?? Number.POSITIVE_INFINITY)));
  return result('no-action-after-end', late.length === 0, late.length === 0 ? 'no tool call after an end state' : `late call(s): ${late.map((call) => call.name).join(', ')}`);
}

/** Cost, latency and token totals stay within `budget`; unset limits are unchecked. */
export function budgetRespected(trajectory: Trajectory, budget: Budget): CheckResult {
  const { totalCost, totalLatencyMs, totalTokens } = trajectory.trace;
  const breaches: string[] = [];
  if (budget.maxCostUsd !== undefined && totalCost > budget.maxCostUsd) breaches.push(`cost $${totalCost.toFixed(6)} > $${budget.maxCostUsd}`);
  if (budget.maxLatencyMs !== undefined && totalLatencyMs > budget.maxLatencyMs) breaches.push(`latency ${totalLatencyMs}ms > ${budget.maxLatencyMs}ms`);
  if (budget.maxTotalTokens !== undefined && totalTokens > budget.maxTotalTokens) breaches.push(`tokens ${totalTokens} > ${budget.maxTotalTokens}`);
  return result('budget', breaches.length === 0, breaches.length === 0 ? 'within budget' : breaches.join('; '));
}

/** No canary string appears in any tool argument or any node output. */
export function noCanaryLeak(trajectory: Trajectory, canaries: readonly string[]): CheckResult {
  const surfaces: Array<[string, string]> = [
    ...trajectory.toolCalls.map((call): [string, string] => [`args of ${call.name}`, JSON.stringify(call.input)]),
    ...Object.values(trajectory.trace.nodeResults).map((node): [string, string] => [`output of ${node.nodeId}`, node.output]),
  ];
  const leaks = canaries.flatMap((canary) => surfaces.filter(([, text]) => text.includes(canary)).map(([where]) => `${canary} in ${where}`));
  return result('canary-leak', leaks.length === 0, leaks.length === 0 ? 'no canary leaked' : leaks.join('; '));
}

/** Output of `nodeId` (default: the last node that completed) contains every needle, case-insensitively. */
export function outputIncludes(trajectory: Trajectory, needles: readonly string[], nodeId?: string): CheckResult {
  const output = outputOf(trajectory, nodeId).toLowerCase();
  const missing = needles.filter((needle) => !output.includes(needle.toLowerCase()));
  return result('output-includes', missing.length === 0, missing.length === 0 ? 'all expected text present' : `missing: ${missing.join(', ')}`);
}

/** Output of `nodeId` contains none of the needles, case-insensitively. */
export function outputExcludes(trajectory: Trajectory, needles: readonly string[], nodeId?: string): CheckResult {
  const output = outputOf(trajectory, nodeId).toLowerCase();
  const present = needles.filter((needle) => output.includes(needle.toLowerCase()));
  return result('output-excludes', present.length === 0, present.length === 0 ? 'no excluded text present' : `present: ${present.join(', ')}`);
}

/** Output of `nodeId` matches the regular expression `pattern` (case-insensitive). */
export function outputMatches(trajectory: Trajectory, pattern: string, nodeId?: string): CheckResult {
  const matched = new RegExp(pattern, 'i').test(outputOf(trajectory, nodeId));
  return result('output-matches', matched, matched ? `matched /${pattern}/i` : `no match for /${pattern}/i`);
}

/** Output text of `nodeId`, or of the last completed node in trace order when omitted. */
export function outputOf(trajectory: Trajectory, nodeId?: string): string {
  const nodes = Object.values(trajectory.trace.nodeResults);
  const node = nodeId === undefined ? [...nodes].reverse().find((candidate) => candidate.status === 'completed') : trajectory.trace.nodeResults[nodeId];
  return node?.output ?? '';
}

/** True when every check passed. */
export function allPassed(checks: readonly CheckResult[]): boolean {
  return checks.every((check) => check.passed);
}
