import { describe, expect, it } from 'vitest';
import { AfterModelCallEvent, BeforeModelCallEvent, MessageAddedEvent } from '@strands-agents/sdk';
import { attachLossSignals } from '../src/agents/executor/loss-signals.js';

type Hook = (event: never) => void;

/** An agent whose hooks the test fires by hand, so no model is needed. */
function hookedAgent() {
  const hooks = new Map<unknown, Hook[]>();
  const agent = {
    messages: [] as unknown[],
    addHook: (eventType: unknown, callback: Hook) => {
      hooks.set(eventType, [...(hooks.get(eventType) ?? []), callback]);
      return () => undefined;
    },
  };
  const fire = (eventType: unknown, event: object): void => {
    for (const callback of hooks.get(eventType) ?? []) callback(event as never);
  };
  return { agent, fire };
}

describe('attachLossSignals', () => {
  it('reports messages a conversation manager removed before the next model call', () => {
    const { agent, fire } = hookedAgent();
    const reduced: unknown[] = [];
    attachLossSignals(agent as never, { onContextReduced: (signal) => reduced.push(signal), onModelRetried: () => undefined });
    for (let index = 0; index < 6; index += 1) {
      agent.messages.push({ index });
      fire(MessageAddedEvent, {});
    }
    fire(BeforeModelCallEvent, {});
    expect(reduced).toEqual([]);
    // A sliding window keeps the last two messages.
    agent.messages.splice(0, 4);
    fire(BeforeModelCallEvent, {});
    fire(BeforeModelCallEvent, {});
    expect(reduced).toEqual([{ droppedMessages: 4, remainingMessages: 2 }]);
  });

  it('reports a model call retried after a failed attempt, naming the failure', () => {
    const { agent, fire } = hookedAgent();
    const retried: unknown[] = [];
    attachLossSignals(agent as never, { onContextReduced: () => undefined, onModelRetried: (signal) => retried.push(signal) });
    fire(AfterModelCallEvent, { attemptCount: 1 });
    fire(AfterModelCallEvent, { attemptCount: 1, error: Object.assign(new Error('overloaded'), { name: 'ModelThrottledError' }) });
    fire(AfterModelCallEvent, { attemptCount: 2 });
    expect(retried).toEqual([{ attempt: 2, previousError: 'ModelThrottledError' }]);
  });
});
