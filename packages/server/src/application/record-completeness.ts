import type { EvidenceEventType } from '../repos/evidence.js';

/** One evidence event of a run attempt, as far as the completeness rules read it. */
export interface RecordedEvent {
  eventType: EvidenceEventType;
  stepId: string | null;
  payload: unknown;
}

/** What one node of the attempt did, as the executor reported it. */
export interface ExecutedNode {
  nodeId: string;
  /** Tokens the node used in this attempt; above zero means it called a model. */
  totalTokens: number;
  /** Names of the tools it called in this attempt, in order; undefined when the node was replayed from a checkpoint. */
  toolCalls: string[] | undefined;
}

/** The outcome the attempt ended with. */
export type AttemptOutcome = 'completed' | 'failed' | 'cancelled';

const TERMINAL: Record<AttemptOutcome, EvidenceEventType> = {
  completed: 'execution.completed',
  failed: 'execution.failed',
  cancelled: 'execution.cancelled',
};

function field(payload: unknown, key: string): unknown {
  return payload !== null && typeof payload === 'object' ? new Map(Object.entries(payload)).get(key) : undefined;
}

/**
 * The gaps in one run attempt's evidence record; empty when it is complete.
 *
 * A complete record has exactly one start and one terminal event matching
 * the outcome, a `model.called` and a `context.assembled` event for every
 * node that used tokens in this attempt, a successful `tool.called` event
 * for every tool call a node made, and an allowing `permission.decided`
 * event for every tool that ran.
 * Nodes replayed from a checkpoint made no calls in this attempt.
 */
export function recordGaps(outcome: AttemptOutcome, nodes: readonly ExecutedNode[], events: readonly RecordedEvent[]): string[] {
  const gaps: string[] = [];
  const count = (type: EvidenceEventType): number => events.filter((event) => event.eventType === type).length;
  if (count('execution.started') !== 1) gaps.push(`expected one execution.started, found ${count('execution.started')}`);
  const terminals = events.filter((event) => Object.values(TERMINAL).includes(event.eventType));
  if (terminals.length !== 1 || terminals[0]?.eventType !== TERMINAL[outcome]) {
    gaps.push(`expected one ${TERMINAL[outcome]} and no other terminal event, found [${terminals.map((event) => event.eventType).join(', ')}]`);
  }
  for (const node of nodes) {
    if (node.toolCalls === undefined) continue;
    const nodeEvents = events.filter((event) => event.stepId === node.nodeId);
    if (node.totalTokens > 0 && !nodeEvents.some((event) => event.eventType === 'model.called')) {
      gaps.push(`node ${node.nodeId} used ${node.totalTokens} tokens with no model.called event`);
    }
    if (node.totalTokens > 0 && !nodeEvents.some((event) => event.eventType === 'context.assembled')) {
      gaps.push(`node ${node.nodeId} called a model with no context.assembled event`);
    }
    const recordedCalls = nodeEvents.filter((event) => event.eventType === 'tool.called' && field(event.payload, 'success') === true);
    for (const name of new Set(node.toolCalls)) {
      const made = node.toolCalls.filter((call) => call === name).length;
      const recorded = recordedCalls.filter((event) => field(event.payload, 'name') === name).length;
      if (recorded < made) gaps.push(`node ${node.nodeId} called ${name} ${made} times but ${recorded} were recorded`);
    }
  }
  const allowed = new Set(events
    .filter((event) => event.eventType === 'permission.decided' && field(event.payload, 'allowed') === true)
    .map((event) => field(event.payload, 'toolName')));
  const ran = new Set(events
    .filter((event) => event.eventType === 'tool.called' && field(event.payload, 'success') === true && field(event.payload, 'replayed') !== true)
    .map((event) => field(event.payload, 'name')));
  for (const name of ran) {
    if (!allowed.has(name)) gaps.push(`tool ${String(name)} ran with no allowing permission.decided event`);
  }
  return gaps;
}
