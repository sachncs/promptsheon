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

describe('ManifestGraphExecutor ready-queue scheduling', () => {
  const runtime = { timeoutMs: 1000, nodeTimeoutMs: 1000, totalTimeoutMs: 5000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 2 };

  it('starts a node as soon as its dependencies complete, without waiting for an unrelated slow node', async () => {
    const { adapter, finished } = recordingAdapter('slow');
    const { executor } = buildExecutorHarness({ modelAdapter: adapter });
    // slow and a start together; b depends only on a and runs while slow is still going.
    const manifest = buildManifest(
      [claudeNode('s', 'slow'), claudeNode('a', 'first'), claudeNode('b', 'second', { node: { dependsOn: ['a'] } })],
      [],
      { runtime },
    );

    const trace = await executor.execute('hash', manifest, { executionId: 'e1', organizationId: HARNESS_ORG, inputs: {} });

    expect(trace.status).toBe('completed');
    expect(finished).toEqual(['first', 'second', 'slow']);
  });

  it('finishes independent branches after one fails, and skips only the failed node\'s dependents', async () => {
    const finished: string[] = [];
    const adapter: ModelAdapter = {
      provider: 'anthropic',
      async invoke(request: ModelRequest) {
        const node = request.input.split('\n')[0] ?? '';
        if (node === 'broken') throw new Error('model refused');
        await new Promise((resolve) => setTimeout(resolve, 10));
        finished.push(node);
        return { text: `${node} done`, promptTokens: 1, completionTokens: 1, costUsd: 0 };
      },
    };
    const { executor, kinds } = buildExecutorHarness({ modelAdapter: adapter });
    // x fails at once; its chain (y, then z) is skipped. The chain a -> b is independent and completes.
    const manifest = buildManifest(
      [
        claudeNode('x', 'broken'),
        claudeNode('y', 'after-broken', { node: { dependsOn: ['x'] } }),
        claudeNode('z', 'after-after', { node: { dependsOn: ['y'] } }),
        claudeNode('a', 'first'),
        claudeNode('b', 'second', { node: { dependsOn: ['a'] } }),
      ],
      [],
      { runtime },
    );

    const trace = await executor.execute('hash', manifest, { executionId: 'e1', organizationId: HARNESS_ORG, inputs: {} });

    expect(trace.status).toBe('failed');
    expect(trace.error).toContain('node x failed');
    expect(finished).toEqual(['first', 'second']);
    expect(trace.nodeResults['b']?.status).toBe('completed');
    expect(trace.nodeResults['y']).toMatchObject({ status: 'skipped', error: 'skipped: upstream node x did not complete' });
    expect(trace.nodeResults['z']).toMatchObject({ status: 'skipped', error: 'skipped: upstream node y did not complete' });
    expect(kinds().filter((kind) => kind === 'node_skipped')).toHaveLength(2);
  });
});

describe('ManifestGraphExecutor node timeout', () => {
  it('fails a node that outlives nodeTimeoutMs without stopping the run or its other nodes', async () => {
    let hungSignal: AbortSignal | undefined;
    const adapter: ModelAdapter = {
      provider: 'anthropic',
      invoke(request: ModelRequest) {
        if (!request.input.startsWith('hang')) return Promise.resolve({ text: 'ok', promptTokens: 1, completionTokens: 1, costUsd: 0 });
        hungSignal = request.signal;
        return new Promise((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(request.signal.reason));
        });
      },
    };
    const { executor } = buildExecutorHarness({ modelAdapter: adapter });
    const manifest = buildManifest(
      [claudeNode('slow', 'hang'), claudeNode('fast', 'answer')],
      [],
      { runtime: { timeoutMs: 1000, nodeTimeoutMs: 50, totalTimeoutMs: 10_000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 4 } },
    );

    const startedAt = Date.now();
    const trace = await executor.execute('hash', manifest, { executionId: 'e1', organizationId: HARNESS_ORG, inputs: {} });

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(hungSignal?.aborted).toBe(true);
    expect(trace.nodeResults['slow']).toMatchObject({ status: 'failed', error: 'node timed out after 50ms' });
    expect(trace.nodeResults['fast']?.status).toBe('completed');
    expect(trace.timedOut).toBeUndefined();
  });
});
