import { describe, expect, it } from 'vitest';
import type { ModelAdapter, ModelRequest } from '../src/application/execution-ports.js';
import { buildManifest } from './helpers/manifest.js';
import { HARNESS_ORG, buildExecutorHarness, claudeNode } from './helpers/executor-harness.js';

/** A model adapter that answers instantly, slower for `slow`, and records the order calls finish in. */
function recordingAdapter(slow: string): { adapter: ModelAdapter; finished: string[] } {
  const finished: string[] = [];
  const adapter: ModelAdapter = {
    provider: 'anthropic',
    async invoke(request: ModelRequest) {
      // The node's system prompt opens the prompt the executor builds.
      const node = request.input.split('\n')[0] ?? '';
      if (node === slow) await new Promise((resolve) => setTimeout(resolve, 50));
      finished.push(node);
      return { text: `${node} done`, promptTokens: 1, completionTokens: 1, costUsd: 0 };
    },
  };
  return { adapter, finished };
}

describe('ManifestGraphExecutor dependsOn', () => {
  it('runs a node only after the nodes it depends on, without passing their output', async () => {
    const { adapter, finished } = recordingAdapter('first');
    const { executor } = buildExecutorHarness({ modelAdapter: adapter });
    const manifest = buildManifest(
      [claudeNode('a', 'first'), claudeNode('b', 'second', { node: { dependsOn: ['a'] } })],
      [],
      { runtime: { timeoutMs: 1000, nodeTimeoutMs: 1000, totalTimeoutMs: 5000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 4 } },
    );

    const trace = await executor.execute('hash', manifest, { executionId: 'e1', organizationId: HARNESS_ORG, inputs: {} });

    expect(trace.status).toBe('completed');
    expect(finished).toEqual(['first', 'second']);
  });

  it('runs independent nodes side by side, so the ordering above comes from dependsOn', async () => {
    const { adapter, finished } = recordingAdapter('first');
    const { executor } = buildExecutorHarness({ modelAdapter: adapter });
    const manifest = buildManifest(
      [claudeNode('a', 'first'), claudeNode('b', 'second')],
      [],
      { runtime: { timeoutMs: 1000, nodeTimeoutMs: 1000, totalTimeoutMs: 5000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 4 } },
    );

    await executor.execute('hash', manifest, { executionId: 'e1', organizationId: HARNESS_ORG, inputs: {} });

    expect(finished).toEqual(['second', 'first']);
  });
});
