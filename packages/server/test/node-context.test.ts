import { describe, expect, it } from 'vitest';
import { MEMORY_HEADING, SETTINGS_HEADING, buildNodeUserMessage, describeNodeContext, resolveEdgeInputs } from '../src/agents/executor/prompt.js';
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

  it('places memory of earlier runs after the user input as model output, oldest first', () => {
    expect(describeNodeContext(node, '{}', [], new Set(), length, { memory: ['earlier', 'later'] }).map((segment) => [segment.source, segment.trust]))
      .toEqual([['system-prompt', 'authored'], ['user-input', 'caller'], ['memory:1', 'model-output'], ['memory:2', 'model-output']]);
  });

  it('places the settings after the user input as authored text, describing a secret without its value', () => {
    const settings = [{ name: 'Go-live cutoff', value: '2026-12-01T00:00:00Z', secret: false }, { name: 'Feed token', value: 'tok-123', secret: true }];
    expect(describeNodeContext(node, '{}', [], new Set(), length, { settings, memory: ['earlier'] }).slice(1)).toEqual([
      { source: 'user-input', trust: 'caller', chars: 2, hash: 'len:2' },
      { source: 'setting:Go-live cutoff', trust: 'authored', chars: 20, hash: 'len:20' },
      { source: 'setting:Feed token', trust: 'authored', chars: 0, hash: 'len:0' },
      { source: 'memory:1', trust: 'model-output', chars: 7, hash: 'len:7' },
    ]);
  });
});

describe('buildNodeUserMessage', () => {
  const node = claudeNode('c', 'You are a reviewer.');

  it('labels memory of earlier runs as data and leaves a message without memory unchanged', () => {
    expect(buildNodeUserMessage(node, '{}', [], { memory: ['earlier', 'later'] }))
      .toBe(`# User input\n{}\n\n${MEMORY_HEADING}\n## Run 1\nearlier\n\n## Run 2\nlater`);
    expect(buildNodeUserMessage(node, '{}', [], {})).toBe('# User input\n{}');
  });

  it('gives each setting by name after the user input, and leaves a message without settings unchanged', () => {
    const settings = [{ name: 'Go-live cutoff', value: '2026-12-01T00:00:00Z', secret: false }];
    expect(buildNodeUserMessage(node, '{}', [], { settings, memory: ['earlier'] }))
      .toBe(`# User input\n{}\n\n${SETTINGS_HEADING}\n## Go-live cutoff\n2026-12-01T00:00:00Z\n\n${MEMORY_HEADING}\n## Run 1\nearlier`);
    expect(buildNodeUserMessage(node, '{}', [], { settings: [] })).toBe('# User input\n{}');
  });
});
