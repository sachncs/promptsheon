import { describe, expect, it } from 'vitest';
import type { ModelAdapter, ModelRequest } from '../src/application/execution-ports.js';
import { buildLeafManifest, buildManifest } from './helpers/manifest.js';
import { HARNESS_ORG, MemoryCheckpoints, buildExecutorHarness, claudeNode } from './helpers/executor-harness.js';
import { NO_NODES_ERROR, type NodeReview } from '../src/agents/executor/executor.js';
import type { AppendEvidenceInput } from '../src/repos/evidence.js';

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

describe('ManifestGraphExecutor node review', () => {
  const runtime = { timeoutMs: 1000, nodeTimeoutMs: 1000, totalTimeoutMs: 5000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 1 };
  const chain = () => buildManifest(
    [claudeNode('a', 'first'), claudeNode('b', 'second', { node: { dependsOn: ['a'] } }), claudeNode('c', 'third', { node: { dependsOn: ['b'] } })],
    [],
    { runtime },
  );
  const recorder = () => {
    const recorded: AppendEvidenceInput[] = [];
    return { recorded, evidence: { record: (input: AppendEvidenceInput) => { recorded.push(input); }, flush: async () => undefined } };
  };

  it('reviews each completed node, and passes the run when no review objects', async () => {
    const { adapter } = recordingAdapter('none');
    const { executor } = buildExecutorHarness({ modelAdapter: adapter });
    const reviewed: NodeReview[] = [];

    const trace = await executor.execute('hash', chain(), {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {},
      reviewNode: async (review) => { reviewed.push(review); return undefined; },
    });

    expect(trace.status).toBe('completed');
    expect(trace.pausedFor).toBeUndefined();
    expect(reviewed).toEqual([
      { nodeId: 'a', output: 'first done', toolCalls: [] },
      { nodeId: 'b', output: 'second done', toolCalls: [] },
      { nodeId: 'c', output: 'third done', toolCalls: [] },
    ]);
  });

  it('pauses the run at a node its review objects to: nothing downstream of it starts, and the trip is recorded', async () => {
    const { adapter, finished } = recordingAdapter('none');
    const { recorded, evidence } = recorder();
    const { executor, kinds } = buildExecutorHarness({ modelAdapter: adapter, evidence });

    const trace = await executor.execute('hash', chain(), {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {},
      reviewNode: async ({ nodeId }) => (nodeId === 'b' ? 'wrote to customers, which a non-goal rules out' : undefined),
    });

    expect(finished).toEqual(['first', 'second']);
    expect({ status: trace.status, pausedFor: trace.pausedFor, error: trace.error })
      .toEqual({ status: 'cancelled', pausedFor: 'wrote to customers, which a non-goal rules out', error: 'paused: wrote to customers, which a non-goal rules out' });
    expect(trace.nodeResults['b']?.status).toBe('completed');
    expect(trace.nodeResults['c']).toMatchObject({ status: 'skipped', error: 'skipped: upstream node b is held for review' });
    expect(kinds()).toContain('drift_detected');
    const trips = recorded.filter((entry) => entry.eventType === 'watchdog.tripped');
    expect(trips).toHaveLength(1);
    expect(trips[0]).toMatchObject({ stepId: 'b', payload: { kind: 'drift' } });
    // The reason can quote run data, so the evidence keeps only its hash.
    expect(JSON.stringify(trips[0]?.payload)).not.toContain('customers');
  });

  it('holds what depends on a node whose review fails, records the failure, and pauses the run on it', async () => {
    const { adapter, finished } = recordingAdapter('none');
    const { recorded, evidence } = recorder();
    const { executor, events } = buildExecutorHarness({ modelAdapter: adapter, evidence });
    const checkpoints = new MemoryCheckpoints();

    const trace = await executor.execute('hash', chain(), {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints,
      reviewNode: async ({ nodeId }) => { if (nodeId === 'a') throw new TypeError('reviewer unavailable'); return undefined; },
    });

    expect(finished).toEqual(['first']);
    expect({ status: trace.status, pausedFor: trace.pausedFor, error: trace.error }).toEqual({
      status: 'cancelled',
      pausedFor: 'review of node a reached no verdict (TypeError)',
      error: 'paused: review of node a reached no verdict (TypeError)',
    });
    expect(trace.nodeResults['b']).toMatchObject({ status: 'skipped', error: 'skipped: upstream node a is held for review' });
    expect(trace.nodeResults['c']?.status).toBe('skipped');
    expect(recorded.filter((entry) => entry.eventType === 'error.observed').map((entry) => entry.payload))
      .toEqual([{ kind: 'node-review', error: 'TypeError' }]);
    expect(events.filter((event) => event.type === 'alert').map((event) => event.data))
      .toEqual([{ kind: 'review_failed', executionId: 'e1', nodeId: 'a', error: 'TypeError' }]);
    // No verdict was reached, so nothing is marked and a resume reviews a again.
    expect(checkpoints.list('e1').find((entry) => entry.stepId === 'a')?.metadata).not.toHaveProperty('reviewed');

    const reviewed: string[] = [];
    const resumed = await executor.execute('hash', chain(), {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints,
      reviewNode: async ({ nodeId }) => { reviewed.push(nodeId); return undefined; },
    });

    expect(resumed.status).toBe('completed');
    expect(reviewed).toEqual(['a', 'b', 'c']);
    // a is replayed, not run again.
    expect(finished).toEqual(['first', 'second', 'third']);
  });

  it('lets a branch independent of a node whose review fails run to the end', async () => {
    const { adapter, finished } = recordingAdapter('none');
    const { executor } = buildExecutorHarness({ modelAdapter: adapter });
    const manifest = buildManifest(
      [claudeNode('a', 'first'), claudeNode('b', 'second', { node: { dependsOn: ['a'] } }), claudeNode('x', 'other'), claudeNode('y', 'after other', { node: { dependsOn: ['x'] } })],
      [],
      { runtime },
    );

    const trace = await executor.execute('hash', manifest, {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {},
      reviewNode: async ({ nodeId }) => { if (nodeId === 'a') throw new TypeError('reviewer unavailable'); return undefined; },
    });

    expect(trace.pausedFor).toBe('review of node a reached no verdict (TypeError)');
    expect(finished.sort()).toEqual(['after other', 'first', 'other']);
    expect(trace.nodeResults['y']?.status).toBe('completed');
    expect(trace.nodeResults['b']?.status).toBe('skipped');
  });

  it('does not review again the nodes a resumed run replays from its checkpoints', async () => {
    const { adapter } = recordingAdapter('none');
    const { executor } = buildExecutorHarness({ modelAdapter: adapter });
    const checkpoints = new MemoryCheckpoints();
    const reviewed: string[] = [];
    const reviewNode = async ({ nodeId }: NodeReview) => { reviewed.push(nodeId); return nodeId === 'a' ? 'drifted' : undefined; };

    const paused = await executor.execute('hash', chain(), { executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints, reviewNode });
    expect(paused.pausedFor).toBe('drifted');
    const resumed = await executor.execute('hash', chain(), { executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints, reviewNode });

    expect(resumed.status).toBe('completed');
    expect(reviewed).toEqual(['a', 'b', 'c']);
  });
});

describe('ManifestGraphExecutor objection with an independent node in flight', () => {
  const runtime = { timeoutMs: 1000, nodeTimeoutMs: 5000, totalTimeoutMs: 10_000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 2 };
  /** fast -> after, and slow on a branch of its own. */
  const manifest = () => buildManifest(
    [claudeNode('fast', 'fast'), claudeNode('after', 'after', { node: { dependsOn: ['fast'] } }), claudeNode('slow', 'slow')],
    [],
    { runtime },
  );

  it('lets the independent node finish and keeps it, starts nothing downstream of the objected node, and pays for each node once', async () => {
    const calls: string[] = [];
    let releaseSlow!: () => void;
    const slowReleased = new Promise<void>((resolve) => { releaseSlow = resolve; });
    const adapter: ModelAdapter = {
      provider: 'anthropic',
      async invoke(request: ModelRequest) {
        const node = request.input.split('\n')[0] ?? '';
        calls.push(node);
        // slow is in flight when fast's review objects, and answers only after the objection.
        if (node === 'slow') await slowReleased;
        return { text: `${node} done`, promptTokens: 1, completionTokens: 1, costUsd: 0.01 };
      },
    };
    const recorded: AppendEvidenceInput[] = [];
    const evidence = { record: (input: AppendEvidenceInput) => { recorded.push(input); }, flush: async () => undefined };
    const { executor, events, kinds } = buildExecutorHarness({ modelAdapter: adapter, evidence });
    const checkpoints = new MemoryCheckpoints();
    const firstSpend: number[] = [];

    const trace = await executor.execute('hash', manifest(), {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints,
      onSpend: ({ spentUsd }) => { firstSpend.push(spentUsd); },
      reviewNode: async ({ nodeId }) => {
        if (nodeId !== 'fast') return undefined;
        // Answer once slow has started, then let slow finish after the objection is in.
        while (!calls.includes('slow')) await new Promise((resolve) => setTimeout(resolve, 1));
        setTimeout(releaseSlow, 10);
        return 'drifted';
      },
    });

    expect({ status: trace.status, pausedFor: trace.pausedFor, error: trace.error })
      .toEqual({ status: 'cancelled', pausedFor: 'drifted', error: 'paused: drifted' });
    expect(trace.nodeResults['slow']).toMatchObject({ status: 'completed', output: 'slow done' });
    expect(trace.nodeResults['after']).toMatchObject({ status: 'skipped', error: 'skipped: upstream node fast is held for review' });
    expect(calls.sort()).toEqual(['fast', 'slow']);
    expect(kinds()).not.toContain('node_cancelled');
    // The pause is announced once, for the objected node, after the independent node finished.
    const drift = events.filter((event) => (event.data as { kind?: string }).kind === 'drift_detected');
    expect(drift.map((event) => event.data)).toEqual([{ kind: 'drift_detected', executionId: 'e1', nodeId: 'fast', reason: 'drifted' }]);
    expect(kinds().indexOf('drift_detected')).toBeGreaterThan(kinds().lastIndexOf('node_complete'));
    expect(recorded.filter((entry) => entry.eventType === 'watchdog.tripped')).toMatchObject([{ stepId: 'fast', payload: { kind: 'drift' } }]);
    expect(trace.totalCost).toBeCloseTo(0.02, 12);
    expect(firstSpend.at(-1)).toBeCloseTo(0.02, 12);
    // The objection is the person's to decide on, so it is marked; slow passed its review.
    const marks = Object.fromEntries(checkpoints.list('e1').map((entry) => [entry.stepId, entry.metadata['reviewed'] === true]));
    expect(marks).toEqual({ fast: true, slow: true });

    // The person resumes after reading the objection: after runs; fast and slow are replayed, not run (or paid for) again.
    calls.length = 0;
    const reviewed: string[] = [];
    const resumedSpend: number[] = [];
    const resumed = await executor.execute('hash', manifest(), {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints,
      onSpend: ({ spentUsd }) => { resumedSpend.push(spentUsd); },
      reviewNode: async ({ nodeId }) => { reviewed.push(nodeId); return undefined; },
    });

    expect(resumed.status).toBe('completed');
    expect(calls).toEqual(['after']);
    expect(reviewed).toEqual(['after']);
    expect(resumed.nodeResults['slow']).toMatchObject({ status: 'completed', output: 'slow done', costUsd: 0.01 });
    expect(resumed.totalCost).toBeCloseTo(0.03, 12);
    expect(resumedSpend.at(-1)).toBeCloseTo(0.01, 12);
  });

  it('still raises the objection when the run ends another way before it can pause for it', async () => {
    // slow never answers, so the run's deadline ends it while fast's objection is held.
    const adapter: ModelAdapter = {
      provider: 'anthropic',
      invoke(request: ModelRequest) {
        const node = request.input.split('\n')[0] ?? '';
        if (node !== 'slow') return Promise.resolve({ text: `${node} done`, promptTokens: 1, completionTokens: 1, costUsd: 0 });
        return new Promise((_resolve, reject) => {
          request.signal?.addEventListener('abort', () => reject(new Error('This operation was aborted')), { once: true });
        });
      },
    };
    const recorded: AppendEvidenceInput[] = [];
    const evidence = { record: (input: AppendEvidenceInput) => { recorded.push(input); }, flush: async () => undefined };
    const { executor, events } = buildExecutorHarness({ modelAdapter: adapter, evidence });
    const checkpoints = new MemoryCheckpoints();
    const shortRun = buildManifest(
      [claudeNode('fast', 'fast'), claudeNode('after', 'after', { node: { dependsOn: ['fast'] } }), claudeNode('slow', 'slow')],
      [],
      { runtime: { ...runtime, totalTimeoutMs: 100 } },
    );

    const trace = await executor.execute('hash', shortRun, {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints,
      reviewNode: async ({ nodeId }) => (nodeId === 'fast' ? 'drifted' : undefined),
    });

    expect({ status: trace.status, timedOut: trace.timedOut, pausedFor: trace.pausedFor }).toEqual({ status: 'failed', timedOut: true, pausedFor: undefined });
    expect(trace.nodeResults['after']).toMatchObject({ status: 'skipped', error: 'skipped: upstream node fast is held for review' });
    const drift = events.filter((event) => (event.data as { kind?: string }).kind === 'drift_detected');
    expect(drift.map((event) => event.data)).toEqual([{ kind: 'drift_detected', executionId: 'e1', nodeId: 'fast', reason: 'drifted' }]);
    expect(recorded.filter((entry) => entry.eventType === 'watchdog.tripped')).toMatchObject([{ stepId: 'fast', payload: { kind: 'drift' } }]);
    // No person was asked to decide on it, so a later attempt reviews fast again.
    expect(checkpoints.list('e1').find((entry) => entry.stepId === 'fast')?.metadata['reviewed']).toBeUndefined();
  });

  it('still raises the objection when the run itself throws before it can pause for it', async () => {
    const adapter: ModelAdapter = {
      provider: 'anthropic',
      async invoke(request: ModelRequest) {
        const node = request.input.split('\n')[0] ?? '';
        if (node === 'slow') {
          await new Promise((resolve) => setTimeout(resolve, 20));
          throw new Error('provider rejected the request');
        }
        return { text: `${node} done`, promptTokens: 1, completionTokens: 1, costUsd: 0 };
      },
    };
    const { executor, events, hub } = buildExecutorHarness({ modelAdapter: adapter });
    // A listener that breaks on slow's failure makes the executor itself throw after fast's objection is held.
    hub.subscribe(HARNESS_ORG, {
      id: 'broken',
      send: (event) => {
        if ((event.data as { kind?: string }).kind === 'node_failed') throw new Error('listener broke');
      },
      close: () => undefined,
    });

    await expect(executor.execute('hash', manifest(), {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints: new MemoryCheckpoints(),
      reviewNode: async ({ nodeId }) => (nodeId === 'fast' ? 'drifted' : undefined),
    })).rejects.toThrow('listener broke');

    const drift = events.filter((event) => (event.data as { kind?: string }).kind === 'drift_detected');
    expect(drift.map((event) => event.data)).toEqual([{ kind: 'drift_detected', executionId: 'e1', nodeId: 'fast', reason: 'drifted' }]);
  });
});

describe('ManifestGraphExecutor halted by a failed run', () => {
  it('starts no review of a node that completes after the run failed', async () => {
    const adapter: ModelAdapter = {
      provider: 'anthropic',
      async invoke(request: ModelRequest) {
        const node = request.input.split('\n')[0] ?? '';
        if (node === 'broken') {
          await new Promise((resolve) => setTimeout(resolve, 20));
          throw new Error('provider rejected the request');
        }
        return { text: `${node} done`, promptTokens: 1, completionTokens: 1, costUsd: 0 };
      },
    };
    const { executor, hub } = buildExecutorHarness({ modelAdapter: adapter });
    // done's completion checkpoint is still being written when broken fails the run.
    let releaseSave!: () => void;
    const saveHeld = new Promise<void>((resolve) => { releaseSave = resolve; });
    const memory = new MemoryCheckpoints();
    const checkpoints = {
      list: (executionId: string) => memory.list(executionId),
      save: async (input: Parameters<MemoryCheckpoints['save']>[0]) => {
        if (input.stepId === 'done' && input.state === 'completed') await saveHeld;
        memory.save(input);
      },
    };
    // A listener that breaks on a node's failure makes the executor itself throw, and so halt the run;
    // the write finishes only once the run has handled that.
    hub.subscribe(HARNESS_ORG, {
      id: 'broken',
      send: (event) => {
        if ((event.data as { kind?: string }).kind !== 'node_failed') return;
        setTimeout(releaseSave, 0);
        throw new Error('listener broke');
      },
      close: () => undefined,
    });
    const reviewed: string[] = [];
    const manifest = buildManifest([claudeNode('done', 'done'), claudeNode('broken', 'broken')], [], {
      runtime: { timeoutMs: 1000, nodeTimeoutMs: 5000, totalTimeoutMs: 10_000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 2 },
    });

    await expect(executor.execute('hash', manifest, {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints,
      reviewNode: async ({ nodeId }) => { reviewed.push(nodeId); return undefined; },
    })).rejects.toThrow('listener broke');

    expect(memory.saved.map((entry) => [entry.stepId, entry.state])).toContainEqual(['done', 'completed']);
    expect(reviewed).toEqual([]);
  });
});

describe('ManifestGraphExecutor review in flight when the run stops', () => {
  /** Resolves once `signal` aborts. */
  const untilAborted = (signal: AbortSignal): Promise<void> => new Promise((resolve) => {
    if (signal.aborted) return resolve();
    signal.addEventListener('abort', () => resolve(), { once: true });
  });

  it('aborts a review the halt catches in flight, never pauses the failed run with its late verdict, and reviews the node on resume', async () => {
    let breaking = true;
    const adapter: ModelAdapter = {
      provider: 'anthropic',
      async invoke(request: ModelRequest) {
        const node = request.input.split('\n')[0] ?? '';
        if (node === 'broken' && breaking) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          throw new Error('provider rejected the request');
        }
        return { text: `${node} done`, promptTokens: 1, completionTokens: 1, costUsd: 0 };
      },
    };
    const { executor, hub, kinds } = buildExecutorHarness({ modelAdapter: adapter });
    // A listener that breaks on a node's failure makes the executor itself throw, and so halt the run.
    hub.subscribe(HARNESS_ORG, {
      id: 'broken',
      send: (event) => {
        if (breaking && (event.data as { kind?: string }).kind === 'node_failed') throw new Error('listener broke');
      },
      close: () => undefined,
    });
    const checkpoints = new MemoryCheckpoints();
    const manifest = buildManifest([claudeNode('done', 'done'), claudeNode('broken', 'broken')], [], {
      runtime: { timeoutMs: 1000, nodeTimeoutMs: 5000, totalTimeoutMs: 10_000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 2 },
    });
    let reviewSignal: AbortSignal | undefined;

    await expect(executor.execute('hash', manifest, {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints,
      // The review is still running when the halt fires, and answers only once it is cut off, with an objection.
      reviewNode: async (_review, signal) => {
        reviewSignal = signal;
        await untilAborted(signal);
        return 'drifted';
      },
    })).rejects.toThrow('listener broke');

    expect(reviewSignal?.aborted).toBe(true);
    expect(kinds()).not.toContain('drift_detected');
    // The late verdict is not marked, so the node is reviewed when the run resumes.
    expect(checkpoints.list('e1').find((entry) => entry.stepId === 'done')).toMatchObject({ state: 'completed' });
    expect(checkpoints.list('e1').find((entry) => entry.stepId === 'done')?.metadata).not.toHaveProperty('reviewed');

    breaking = false;
    const reviewed: string[] = [];
    const resumed = await executor.execute('hash', manifest, {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints,
      reviewNode: async ({ nodeId }) => { reviewed.push(nodeId); return undefined; },
    });

    expect(resumed.status).toBe('completed');
    expect(reviewed.sort()).toEqual(['broken', 'done']);
  });

  it('keeps a run that ran out of time failed when a review answers after the deadline', async () => {
    const { adapter } = recordingAdapter('none');
    const { executor, kinds } = buildExecutorHarness({ modelAdapter: adapter });
    const manifest = buildManifest([claudeNode('a', 'first'), claudeNode('b', 'second', { node: { dependsOn: ['a'] } })], [], {
      runtime: { timeoutMs: 1000, nodeTimeoutMs: 1000, totalTimeoutMs: 50, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 1 },
    });

    const trace = await executor.execute('hash', manifest, {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {},
      reviewNode: async (_review, signal) => { await untilAborted(signal); return 'drifted'; },
    });

    expect({ status: trace.status, timedOut: trace.timedOut, pausedFor: trace.pausedFor })
      .toEqual({ status: 'failed', timedOut: true, pausedFor: undefined });
    expect(kinds()).not.toContain('drift_detected');
  });
});

describe('ManifestGraphExecutor resume of a node completed while the run was stopping', () => {
  it('reviews the replayed node before its dependents run, and does not review again a node whose verdict was marked', async () => {
    const log: string[] = [];
    const adapter: ModelAdapter = {
      provider: 'anthropic',
      async invoke(request: ModelRequest) {
        const node = request.input.split('\n')[0] ?? '';
        log.push(`run ${node}`);
        return { text: `${node} done`, promptTokens: 1, completionTokens: 1, costUsd: 0 };
      },
    };
    const { executor } = buildExecutorHarness({ modelAdapter: adapter });
    // slow's completion checkpoint is still being written when the caller cancels the run.
    const caller = new AbortController();
    let releaseSave!: () => void;
    const saveHeld = new Promise<void>((resolve) => { releaseSave = resolve; });
    const memory = new MemoryCheckpoints();
    const checkpoints = {
      list: (executionId: string) => memory.list(executionId),
      save: async (input: Parameters<MemoryCheckpoints['save']>[0]) => {
        if (input.stepId === 'slow' && input.state === 'completed') await saveHeld;
        memory.save(input);
      },
    };
    const manifest = buildManifest(
      [claudeNode('fast', 'fast'), claudeNode('slow', 'slow'), claudeNode('after', 'after', { node: { dependsOn: ['slow'] } })],
      [],
      { runtime: { timeoutMs: 1000, nodeTimeoutMs: 5000, totalTimeoutMs: 10_000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 2 } },
    );

    const stopped = await executor.execute('hash', manifest, {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints, signal: caller.signal,
      reviewNode: async ({ nodeId }) => {
        log.push(`review ${nodeId}`);
        if (nodeId === 'fast') setTimeout(() => { caller.abort(); releaseSave(); }, 0);
        return undefined;
      },
    });

    expect(stopped.status).toBe('cancelled');
    expect(stopped.nodeResults['slow']?.status).toBe('completed');
    // slow completed while the run was stopping, so no review started for it.
    expect(log).toEqual(['run fast', 'run slow', 'review fast']);
    expect(memory.list('e1').find((entry) => entry.stepId === 'fast')?.metadata).toMatchObject({ reviewed: true });

    log.length = 0;
    const resumed = await executor.execute('hash', manifest, {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints,
      reviewNode: async ({ nodeId }) => { log.push(`review ${nodeId}`); return undefined; },
    });

    expect(resumed.status).toBe('completed');
    expect(log).toEqual(['review slow', 'run after', 'review after']);
  });

  it('pauses a resumed run when a replayed node\'s review objects, before its dependents run', async () => {
    const { adapter, finished } = recordingAdapter('none');
    const { executor } = buildExecutorHarness({ modelAdapter: adapter });
    const checkpoints = new MemoryCheckpoints();
    // An earlier attempt completed a and crashed before reviewing it.
    checkpoints.save({ executionId: 'e1', stepId: 'a', state: 'completed', output: 'first done', metadata: { totalTokens: 2, latencyMs: 1, costUsd: 0 } });
    const manifest = buildManifest([claudeNode('a', 'first'), claudeNode('b', 'second', { node: { dependsOn: ['a'] } })], [], {
      runtime: { timeoutMs: 1000, nodeTimeoutMs: 1000, totalTimeoutMs: 5000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 1 },
    });

    const trace = await executor.execute('hash', manifest, {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints,
      reviewNode: async ({ nodeId }) => (nodeId === 'a' ? 'drifted' : undefined),
    });

    expect({ status: trace.status, pausedFor: trace.pausedFor }).toEqual({ status: 'cancelled', pausedFor: 'drifted' });
    expect(finished).toEqual([]);
    expect(checkpoints.list('e1').find((entry) => entry.stepId === 'a')?.metadata).toEqual({ totalTokens: 2, latencyMs: 1, costUsd: 0, reviewed: true });
  });
});

describe('ManifestGraphExecutor objections that race each other', () => {
  it('does not mark a node reviewed when its objection loses the pause to another node\'s, so a resume reviews it again', async () => {
    const { adapter, finished } = recordingAdapter('none');
    const { executor } = buildExecutorHarness({ modelAdapter: adapter });
    const memory = new MemoryCheckpoints();
    // Saving a review mark takes a moment, as a durable store's write does, so both verdicts are in hand before either pauses.
    const checkpoints = {
      list: (executionId: string) => memory.list(executionId),
      save: async (input: Parameters<MemoryCheckpoints['save']>[0]) => {
        if (input.metadata?.['reviewed'] === true) await new Promise((resolve) => setTimeout(resolve, 5));
        memory.save(input);
      },
    };
    const manifest = buildManifest(
      [claudeNode('x', 'x'), claudeNode('y', 'y'), claudeNode('after', 'after', { node: { dependsOn: ['x', 'y'] } })],
      [],
      { runtime: { timeoutMs: 1000, nodeTimeoutMs: 5000, totalTimeoutMs: 10_000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 2 } },
    );
    let arrived = 0;
    let releaseVerdicts!: () => void;
    const bothVerdicts = new Promise<void>((resolve) => { releaseVerdicts = resolve; });

    const paused = await executor.execute('hash', manifest, {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints,
      reviewNode: async ({ nodeId }) => {
        if (++arrived === 2) releaseVerdicts();
        await bothVerdicts;
        return `${nodeId} drifted`;
      },
    });

    expect(paused.status).toBe('cancelled');
    const winner = paused.pausedFor === 'x drifted' ? 'x' : 'y';
    const loser = winner === 'x' ? 'y' : 'x';
    const marks = Object.fromEntries(memory.list('e1').map((entry) => [entry.stepId, entry.metadata?.['reviewed'] === true]));
    expect(marks).toEqual({ [winner]: true, [loser]: false });

    // The person resumes after reading the winner's reason; the loser's objection must still be heard before `after` runs.
    const resumed = await executor.execute('hash', manifest, {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints,
      reviewNode: async ({ nodeId }) => (nodeId === loser ? `${nodeId} drifted` : undefined),
    });

    expect({ status: resumed.status, pausedFor: resumed.pausedFor }).toEqual({ status: 'cancelled', pausedFor: `${loser} drifted` });
    expect(finished).not.toContain('after');
  });
});

describe('ManifestGraphExecutor resume with unreviewed nodes on independent branches', () => {
  /** Two chains, a1 -> a2 and b1 -> b2, whose first nodes an earlier attempt completed and never reviewed. */
  const branches = () => {
    const checkpoints = new MemoryCheckpoints();
    for (const id of ['a1', 'b1']) {
      checkpoints.save({ executionId: 'e1', stepId: id, state: 'completed', output: `${id} done`, metadata: { totalTokens: 2, latencyMs: 1, costUsd: 0 } });
    }
    const manifest = buildManifest(
      [
        claudeNode('a1', 'a1'), claudeNode('a2', 'a2', { node: { dependsOn: ['a1'] } }),
        claudeNode('b1', 'b1'), claudeNode('b2', 'b2', { node: { dependsOn: ['b1'] } }),
      ],
      [],
      { runtime: { timeoutMs: 1000, nodeTimeoutMs: 5000, totalTimeoutMs: 10_000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 2 } },
    );
    const log: string[] = [];
    const adapter: ModelAdapter = {
      provider: 'anthropic',
      async invoke(request: ModelRequest) {
        const node = request.input.split('\n')[0] ?? '';
        log.push(`run ${node}`);
        return { text: `${node} done`, promptTokens: 1, completionTokens: 1, costUsd: 0 };
      },
    };
    // a1's review answers only once b2 has run and been reviewed, or after a second if b2 waits on it.
    let releaseA1!: () => void;
    const b2Reviewed = new Promise<void>((resolve) => { releaseA1 = resolve; setTimeout(resolve, 1_000); });
    const reviewer = (a1Verdict: string | undefined) => async ({ nodeId }: NodeReview): Promise<string | undefined> => {
      log.push(`review ${nodeId}`);
      if (nodeId === 'b2') releaseA1();
      if (nodeId !== 'a1') return undefined;
      await b2Reviewed;
      log.push(`verdict a1`);
      return a1Verdict;
    };
    return { checkpoints, manifest, log, adapter, reviewer };
  };

  it('lets a branch run while another branch\'s replayed node is still under review, and holds that node\'s dependents until it passes', async () => {
    const { checkpoints, manifest, log, adapter, reviewer } = branches();
    const { executor } = buildExecutorHarness({ modelAdapter: adapter });

    const trace = await executor.execute('hash', manifest, { executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints, reviewNode: reviewer(undefined) });

    expect(trace.status).toBe('completed');
    expect(log.indexOf('review b2')).toBeLessThan(log.indexOf('verdict a1'));
    expect(log.indexOf('verdict a1')).toBeLessThan(log.indexOf('run a2'));
    expect(log.filter((entry) => entry.startsWith('run')).sort()).toEqual(['run a2', 'run b2']);
  });

  it('never runs a dependent of a replayed node whose review objects, while the other branch completes', async () => {
    const { checkpoints, manifest, log, adapter, reviewer } = branches();
    const { executor } = buildExecutorHarness({ modelAdapter: adapter });

    const trace = await executor.execute('hash', manifest, { executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints, reviewNode: reviewer('drifted') });

    expect({ status: trace.status, pausedFor: trace.pausedFor }).toEqual({ status: 'cancelled', pausedFor: 'drifted' });
    expect(log).not.toContain('run a2');
    expect(trace.nodeResults['a2']).toMatchObject({ status: 'skipped', error: 'skipped: upstream node a1 is held for review' });
    expect(trace.nodeResults['b2']?.status).toBe('completed');
    expect(checkpoints.list('e1').find((entry) => entry.stepId === 'a1')?.metadata).toMatchObject({ reviewed: true });
  });
});

describe('ManifestGraphExecutor resume with a chain of unreviewed nodes', () => {
  it('reviews a replayed node only after the replayed nodes it depends on passed, so an objection upstream holds everything downstream', async () => {
    const { adapter, finished } = recordingAdapter('none');
    const { executor } = buildExecutorHarness({ modelAdapter: adapter });
    const checkpoints = new MemoryCheckpoints();
    // An earlier attempt completed a and b and reviewed neither; c is still to run.
    for (const id of ['a', 'b']) {
      checkpoints.save({ executionId: 'e1', stepId: id, state: 'completed', output: `${id} done`, metadata: { totalTokens: 2, latencyMs: 1, costUsd: 0 } });
    }
    const manifest = buildManifest(
      [claudeNode('a', 'first'), claudeNode('b', 'second', { node: { dependsOn: ['a'] } }), claudeNode('c', 'third', { node: { dependsOn: ['b'] } })],
      [],
      { runtime: { timeoutMs: 1000, nodeTimeoutMs: 5000, totalTimeoutMs: 10_000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 4 } },
    );
    const reviewed: string[] = [];

    const trace = await executor.execute('hash', manifest, {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints,
      reviewNode: async ({ nodeId }) => {
        reviewed.push(nodeId);
        if (nodeId !== 'a') return undefined;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return 'drifted';
      },
    });

    expect({ status: trace.status, pausedFor: trace.pausedFor }).toEqual({ status: 'cancelled', pausedFor: 'drifted' });
    expect(reviewed).toEqual(['a']);
    expect(finished).toEqual([]);
    // b completed in the earlier attempt and waits for its own review on resume: held, never shown as skipped.
    expect(trace.nodeResults['b']).toMatchObject({ status: 'completed', output: 'b done' });
    expect(trace.nodeResults['c']).toMatchObject({ status: 'skipped', error: 'skipped: upstream node b is held for review' });
  });
});

describe('ManifestGraphExecutor tool calls saved for a resume review', () => {
  const runtime = { timeoutMs: 1000, nodeTimeoutMs: 1000, totalTimeoutMs: 5000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 1 };
  const single = () => buildManifest([claudeNode('a', 'first')], [], { runtime });
  const recorder = () => {
    const recorded: AppendEvidenceInput[] = [];
    return { recorded, evidence: { record: (input: AppendEvidenceInput) => { recorded.push(input); }, flush: async () => undefined } };
  };

  it('reviews a replayed node an attempt with no reviewer completed on its output alone, marked as such, and records the gap', async () => {
    const { adapter, finished } = recordingAdapter('none');
    const { recorded, evidence } = recorder();
    const { executor } = buildExecutorHarness({ modelAdapter: adapter, evidence });
    const checkpoints = new MemoryCheckpoints();
    const withDependent = () => buildManifest([claudeNode('a', 'first'), claudeNode('b', 'second', { node: { dependsOn: ['a'] } })], [], { runtime });
    // The first attempt had no reviewer (the intent was confirmed later), so a kept no tool calls; it paused before b.
    checkpoints.save({ executionId: 'e1', stepId: 'a', state: 'completed', output: 'first done', metadata: { totalTokens: 2, latencyMs: 1, costUsd: 0 } });
    const reviewed: NodeReview[] = [];

    const trace = await executor.execute('hash', withDependent(), {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints, reviewNode: async (review) => { reviewed.push(review); return undefined; },
    });

    expect(trace.status).toBe('completed');
    expect(finished).toEqual(['second']);
    expect(reviewed).toEqual([
      { nodeId: 'a', output: 'first done', toolCalls: [], toolCallsUnknown: true },
      { nodeId: 'b', output: 'second done', toolCalls: [] },
    ]);
    expect(recorded.filter((entry) => entry.eventType === 'context.lost').map((entry) => [entry.stepId, entry.payload]))
      .toEqual([['a', { kind: 'review-tool-calls' }]]);
  });

  it('keeps an empty list for a reviewed node that made no tool calls, so a resumed review knows it made none', async () => {
    const { adapter } = recordingAdapter('none');
    const { recorded, evidence } = recorder();
    const { executor } = buildExecutorHarness({ modelAdapter: adapter, evidence });
    const checkpoints = new MemoryCheckpoints();
    let reviewerUp = false;
    const reviewed: NodeReview[] = [];
    const reviewNode = async (review: NodeReview): Promise<string | undefined> => {
      if (!reviewerUp) throw new TypeError('reviewer unavailable');
      reviewed.push(review);
      return undefined;
    };

    const paused = await executor.execute('hash', single(), { executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints, reviewNode });
    expect(paused.pausedFor).toBe('review of node a reached no verdict (TypeError)');
    expect(checkpoints.list('e1').find((entry) => entry.stepId === 'a')?.metadata).toMatchObject({ toolCalls: [] });

    reviewerUp = true;
    const resumed = await executor.execute('hash', single(), { executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints, reviewNode });

    expect(resumed.status).toBe('completed');
    expect(reviewed).toEqual([{ nodeId: 'a', output: 'first done', toolCalls: [] }]);
    expect(recorded.filter((entry) => entry.eventType === 'context.lost')).toEqual([]);
  });

  it('counts the review of a replayed node whose saved tool calls cannot be read as failed: recorded, unmarked, never passed blind', async () => {
    const { adapter } = recordingAdapter('none');
    const { recorded, evidence } = recorder();
    const { executor } = buildExecutorHarness({ modelAdapter: adapter, evidence });
    const checkpoints = new MemoryCheckpoints();
    checkpoints.save({ executionId: 'e1', stepId: 'a', state: 'completed', output: 'first done', metadata: { totalTokens: 2, latencyMs: 1, costUsd: 0, toolCalls: [{ tool: 7 }] } });
    const reviewed: string[] = [];

    const trace = await executor.execute('hash', single(), {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints, reviewNode: async ({ nodeId }) => { reviewed.push(nodeId); return undefined; },
    });

    expect({ status: trace.status, pausedFor: trace.pausedFor })
      .toEqual({ status: 'cancelled', pausedFor: 'review of node a reached no verdict (SavedToolCallsUnreadableError)' });
    expect(reviewed).toEqual([]);
    expect(recorded.filter((entry) => entry.eventType === 'error.observed').map((entry) => entry.payload))
      .toEqual([{ kind: 'node-review', error: 'SavedToolCallsUnreadableError' }]);
    expect(checkpoints.list('e1').find((entry) => entry.stepId === 'a')?.metadata).not.toHaveProperty('reviewed');
  });
});

describe('ManifestGraphExecutor resume with a reviewed node below an unreviewed one', () => {
  it('holds what depends on a reviewed replayed node until the unreviewed node above it passes', async () => {
    const { adapter, finished } = recordingAdapter('none');
    const { executor } = buildExecutorHarness({ modelAdapter: adapter });
    const checkpoints = new MemoryCheckpoints();
    // An earlier attempt's review of a threw, so b ran and was reviewed; c is still to run.
    checkpoints.save({ executionId: 'e1', stepId: 'a', state: 'completed', output: 'a done', metadata: { totalTokens: 2, latencyMs: 1, costUsd: 0 } });
    checkpoints.save({ executionId: 'e1', stepId: 'b', state: 'completed', output: 'b done', metadata: { totalTokens: 2, latencyMs: 1, costUsd: 0, reviewed: true } });
    const manifest = buildManifest(
      [claudeNode('a', 'first'), claudeNode('b', 'second', { node: { dependsOn: ['a'] } }), claudeNode('c', 'third', { node: { dependsOn: ['b'] } })],
      [],
      { runtime: { timeoutMs: 1000, nodeTimeoutMs: 5000, totalTimeoutMs: 10_000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 4 } },
    );
    const reviewed: string[] = [];

    const trace = await executor.execute('hash', manifest, {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints,
      reviewNode: async ({ nodeId }) => {
        reviewed.push(nodeId);
        await new Promise((resolve) => setTimeout(resolve, 20));
        return nodeId === 'a' ? 'drifted' : undefined;
      },
    });

    expect({ status: trace.status, pausedFor: trace.pausedFor }).toEqual({ status: 'cancelled', pausedFor: 'drifted' });
    expect(reviewed).toEqual(['a']);
    expect(finished).toEqual([]);
    expect(trace.nodeResults['b']?.status).toBe('completed');
  });
});

describe('ManifestGraphExecutor resume review that objects while an independent node runs', () => {
  it('lets the independent node finish instead of cancelling it, pauses once it has, and never runs it again', async () => {
    const calls: string[] = [];
    let releaseB!: () => void;
    const bReleased = new Promise<void>((resolve) => { releaseB = resolve; });
    const adapter: ModelAdapter = {
      provider: 'anthropic',
      async invoke(request: ModelRequest) {
        const node = request.input.split('\n')[0] ?? '';
        calls.push(node);
        // b is in flight when a1's review objects, and answers only after the objection.
        if (node === 'b') await bReleased;
        return { text: `${node} done`, promptTokens: 1, completionTokens: 1, costUsd: 0.01 };
      },
    };
    const { executor, kinds } = buildExecutorHarness({ modelAdapter: adapter });
    const checkpoints = new MemoryCheckpoints();
    // An earlier attempt completed a1 and stopped before reviewing it.
    checkpoints.save({ executionId: 'e1', stepId: 'a1', state: 'completed', output: 'a1 done', metadata: { totalTokens: 2, latencyMs: 1, costUsd: 0 } });
    const manifest = buildManifest(
      [claudeNode('a1', 'a1'), claudeNode('a2', 'a2', { node: { dependsOn: ['a1'] } }), claudeNode('b', 'b')],
      [],
      { runtime: { timeoutMs: 1000, nodeTimeoutMs: 5000, totalTimeoutMs: 10_000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 2 } },
    );

    const trace = await executor.execute('hash', manifest, {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints,
      reviewNode: async ({ nodeId }) => {
        if (nodeId !== 'a1') return undefined;
        // Answer once b has started, then let b finish after the objection is in.
        while (!calls.includes('b')) await new Promise((resolve) => setTimeout(resolve, 1));
        setTimeout(releaseB, 10);
        return 'drifted';
      },
    });

    expect({ status: trace.status, pausedFor: trace.pausedFor, error: trace.error }).toEqual({ status: 'cancelled', pausedFor: 'drifted', error: 'paused: drifted' });
    expect(trace.nodeResults['b']).toMatchObject({ status: 'completed', output: 'b done' });
    expect(trace.nodeResults['a2']?.status).toBe('skipped');
    expect(kinds()).not.toContain('node_cancelled');
    expect(kinds()).toContain('drift_detected');
    expect(checkpoints.list('e1').find((entry) => entry.stepId === 'a1')?.metadata).toMatchObject({ reviewed: true });

    // The person resumes after reading the objection: a2 runs, b is replayed, not run (or paid for) again.
    const resumed = await executor.execute('hash', manifest, {
      executionId: 'e1', organizationId: HARNESS_ORG, inputs: {}, checkpoints, reviewNode: async () => undefined,
    });

    expect(resumed.status).toBe('completed');
    expect(calls).toEqual(['b', 'a2']);
  });
});

describe('ManifestGraphExecutor with nothing to run', () => {
  it.each([
    ['the provider-neutral adapter', true],
    ['the Strands path', false],
  ])('fails a manifest with no nodes on %s, saying why, rather than completing it with no answer', async (_path, withAdapter) => {
    const { adapter } = recordingAdapter('none');
    const { executor, events } = buildExecutorHarness(withAdapter ? { modelAdapter: adapter } : {});

    const trace = await executor.execute('hash', buildLeafManifest(), { executionId: 'e1', organizationId: HARNESS_ORG, inputs: { input: 'Hello' } });

    expect(trace).toMatchObject({ status: 'failed', error: NO_NODES_ERROR, nodeResults: {}, totalCost: 0 });
    expect(trace.retryable).toBeUndefined();
    const ends = events.filter((event) => (event.data as { kind?: string }).kind === 'execution_complete');
    expect(ends.map((event) => (event.data as { status?: string }).status)).toEqual(['failed']);
  });
});
