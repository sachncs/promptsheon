import { describe, expect, it } from 'vitest';
import { recordGaps, type ExecutedNode, type RecordedEvent } from '../src/application/record-completeness.js';

const event = (eventType: RecordedEvent['eventType'], stepId: string | null = null, payload: unknown = {}): RecordedEvent => ({ eventType, stepId, payload });

/** The record of a run whose one node assembled its context, called a model and then `kb_search` once, all of it recorded. */
const complete: RecordedEvent[] = [
  event('execution.started'),
  event('permission.decided', null, { toolName: 'kb_search', allowed: true }),
  event('context.assembled', 'answer'),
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
    ['a model call whose context left no record', complete.filter((item) => item.eventType !== 'context.assembled'), 'no context.assembled'],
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
    const events = [event('execution.started'), event('context.assembled', 'answer'), event('model.called', 'answer'), event('tool.called', 'answer', { name: 'kb_search', success: true, replayed: true }), event('execution.completed')];
    expect(recordGaps('completed', [node], events)).toEqual([]);
  });

  it('names the counts it found, for a doubled start and for a run ended twice', () => {
    const events = [event('execution.started'), ...complete, event('execution.failed')];
    expect(recordGaps('completed', [node], events)).toEqual([
      'expected one execution.started, found 2',
      'expected one execution.completed and no other terminal event, found [execution.completed, execution.failed]',
    ]);
  });

  it('expects the terminal event of the outcome, including a cancellation', () => {
    const ended = (terminal: RecordedEvent['eventType']) => [event('execution.started'), event(terminal)];
    expect(recordGaps('cancelled', [], ended('execution.cancelled'))).toEqual([]);
    expect(recordGaps('completed', [], ended('execution.failed'))).toEqual(['expected one execution.completed and no other terminal event, found [execution.failed]']);
    expect(recordGaps('cancelled', [], ended('execution.completed'))).toEqual(['expected one execution.cancelled and no other terminal event, found [execution.completed]']);
  });

  it('holds each node to its own events: another node\'s model and tool records do not count', () => {
    const other: ExecutedNode = { nodeId: 'other', totalTokens: 50, toolCalls: ['kb_search'] };
    expect(recordGaps('completed', [node, other], complete)).toEqual([
      'node other used 50 tokens with no model.called event',
      'node other called a model with no context.assembled event',
      'node other called kb_search 1 times but 0 were recorded',
    ]);
  });

  it('counts calls per tool name: a record of one tool does not stand in for another', () => {
    const twoTools: ExecutedNode = { nodeId: 'answer', totalTokens: 120, toolCalls: ['kb_search', 'kb_search', 'send_email'] };
    const events = [...complete, event('tool.called', 'answer', { name: 'kb_search', success: true }), event('tool.called', 'answer', { name: 'kb_search', success: true })];
    expect(recordGaps('completed', [twoTools], events)).toEqual(['node answer called send_email 1 times but 0 were recorded']);
  });

  it('requires an allowing decision for each tool that ran: a denial, or a decision for another tool, is not one', () => {
    const decidedAs = (payload: Record<string, unknown>) => complete.map((item) => item.eventType === 'permission.decided' ? event('permission.decided', null, payload) : item);
    const gap = ['tool kb_search ran with no allowing permission.decided event'];
    expect(recordGaps('completed', [node], decidedAs({ toolName: 'kb_search', allowed: false }))).toEqual(gap);
    expect(recordGaps('completed', [node], decidedAs({ toolName: 'send_email', allowed: true }))).toEqual(gap);
    // A failed call ran nothing, so it needs no decision.
    const failedOnly = [event('execution.started'), event('context.assembled', 'answer'), event('model.called', 'answer'), event('tool.called', 'answer', { name: 'kb_search', success: false }), event('execution.completed')];
    expect(recordGaps('completed', [{ ...node, toolCalls: [] }], failedOnly)).toEqual([]);
  });

  it('reads a malformed payload as missing fields instead of throwing', () => {
    const events = [event('execution.started'), event('context.assembled', 'answer'), event('model.called', 'answer'), event('tool.called', 'answer', null), event('permission.decided', null, 'allowed'), event('execution.completed')];
    expect(recordGaps('completed', [node], events)).toEqual(['node answer called kb_search 1 times but 0 were recorded']);
  });
});
