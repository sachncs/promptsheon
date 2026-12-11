import { describe, expect, it } from 'vitest';
import { describeNodeContext, resolveEdgeInputs } from '../src/agents/executor/prompt.js';
import { claudeNode } from './helpers/executor-harness.js';

const length = (text: string): string => `len:${text.length}`;

describe('describeNodeContext', () => {
  const node = claudeNode('c', 'You are a reviewer.');
  const upstream = [
    ...resolveEdgeInputs({ from: 'a', to: 'c', mapping: {} }, 'clean summary'),
    ...resolveEdgeInputs({ from: 'b', to: 'c', mapping: { notes: '$' } }, 'text that followed a flagged tool result'),
  ];

  it('marks a value from a tainted upstream node untrusted and the others by their origin', () => {
    expect(describeNodeContext(node, '{}', upstream, new Set(['b']), length)).toEqual([
      { source: 'system-prompt', trust: 'authored', chars: 19, hash: 'len:19' },
      { source: 'user-input', trust: 'caller', chars: 2, hash: 'len:2' },
      { source: 'upstream:a', trust: 'model-output', chars: 13, hash: 'len:13' },
      { source: 'upstream:b', trust: 'untrusted', chars: 40, hash: 'len:40' },
    ]);
  });

  it('names the upstream node, not the name a mapping delivers the value under', () => {
    expect(upstream.map((entry) => [entry.source, entry.name])).toEqual([['a', 'a'], ['b', 'notes']]);
  });
});
