import { describe, expect, it } from 'vitest';
import { recordGaps, type ExecutedNode, type RecordedEvent } from '../src/application/record-completeness.js';

const event = (eventType: RecordedEvent['eventType'], stepId: string | null = null, payload: unknown = {}): RecordedEvent => ({ eventType, stepId, payload });

/** The record of a run whose one node called a model and then `kb_search` once, all of it recorded. */
const complete: RecordedEvent[] = [
  event('execution.started'),
  event('permission.decided', null, { toolName: 'kb_search', allowed: true }),
  event('model.called', 'answer'),
  event('tool.called', 'answer', { name: 'kb_search', success: true }),
  event('execution.completed'),
];
const node: ExecutedNode = { nodeId: 'answer', totalTokens: 120, toolCalls: ['kb_search'] };

describe('recordGaps', () => {
  it('finds no gap in a complete record', () => {
    expect(recordGaps('completed', [node], complete)).toEqual([]);
  });

  it.each([
    ['a missing start', complete.filter((item) => item.eventType !== 'execution.started'), 'execution.started'],
    ['a missing terminal event', complete.filter((item) => item.eventType !== 'execution.completed'), 'execution.completed'],
    ['a terminal event that contradicts the outcome', [...complete, event('execution.failed')], 'no other terminal event'],
    ['a model call that left no record', complete.filter((item) => item.eventType !== 'model.called'), 'no model.called'],
    ['a tool call that left no record', complete.filter((item) => item.eventType !== 'tool.called'), 'called kb_search 1 times but 0 were recorded'],
    ['a tool that ran without an allowing decision', complete.filter((item) => item.eventType !== 'permission.decided'), 'kb_search ran with no allowing'],
  ])('reports %s', (_label, events, gap) => {
    expect(recordGaps('completed', [node], events).join('\n')).toContain(gap);
  });

  it('does not count a denied decision as allowing, nor a failed call as recording one', () => {
    const events = complete.map((item) => item.eventType === 'permission.decided'
      ? event('permission.decided', null, { toolName: 'kb_search', allowed: false })
      : item.eventType === 'tool.called' ? event('tool.called', 'answer', { name: 'kb_search', success: false }) : item);
    expect(recordGaps('completed', [node], events)).toEqual([expect.stringContaining('called kb_search 1 times but 0 were recorded')]);
  });

  it('expects nothing of a node replayed from a checkpoint or one that used no tokens', () => {
    const events = [event('execution.started'), event('execution.failed')];
    expect(recordGaps('failed', [{ nodeId: 'replayed', totalTokens: 500, toolCalls: undefined }, { nodeId: 'idle', totalTokens: 0, toolCalls: [] }], events)).toEqual([]);
  });

  it('does not require a fresh decision for a tool call replayed from the journal', () => {
    const events = [event('execution.started'), event('model.called', 'answer'), event('tool.called', 'answer', { name: 'kb_search', success: true, replayed: true }), event('execution.completed')];
    expect(recordGaps('completed', [node], events)).toEqual([]);
  });
});
