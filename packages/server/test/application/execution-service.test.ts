import { afterEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import type { CanaryRequestContext, Manifest } from '@promptsheon/shared';
import { selectByCanary, type CanaryRelease } from '../../src/application/canary-routing.js';
import { ExecutionService, type ExecutionManifestStore, type ExecutionReleaseStore, type SampledLiveRun } from '../../src/application/execution-service.js';
import { buildTestDb } from '../helpers/db.js';
import { startManifestRunQueue, type ManifestRunQueueHarness } from '../helpers/manifest-run-queue.js';

const manifest: Manifest = {
  id: 'manifest-1',
  version: 1,
  prompt: { systemPrompt: 'system', userTemplate: '{{input}}' },
  model: { provider: 'openai', modelId: 'gpt-4', temperature: 0.2, maxTokens: 100 },
  runtime: {
    timeoutMs: 1_000,
    nodeTimeoutMs: 1_000,
    totalTimeoutMs: 5_000,
    maxRetries: 0,
    canaryPercent: 0,
    concurrencyLimit: 1,
  },
  context: { inputsSchema: {}, outputsSchema: {}, requiredContextVars: [] },
  memory: { enabled: false, type: 'stateless' },
  guardrails: { pre: [], post: [] },
  tools: [],
  mcpServers: [],
  evaluation: { datasets: [], scorers: [], passThreshold: 0.5 },
  nodes: [],
  edges: [],
  metadata: { capabilityId: 'capability-1' },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const COMPLETED_TRACE = {
  executionId: 'execution-1',
  manifestHash: 'hash-1',
  status: 'completed' as const,
  startedAt: '2026-01-01T00:00:00.000Z',
  endedAt: '2026-01-01T00:00:01.000Z',
  nodeResults: { 'node-1': { output: 'done' } },
  totalCost: 0.01,
  totalLatencyMs: 100,
  totalTokens: 12,
};

let db: Database.Database | undefined;
let queue: ManifestRunQueueHarness<ExecutionService> | undefined;

afterEach(async () => {
  await queue?.stop();
  db?.close();
  queue = undefined;
  db = undefined;
});

/** The service over a real durable queue in a fresh database, with mocked stores and runner. */
function dependencies(overrides: {
  manifests?: ExecutionManifestStore;
  releases?: ExecutionReleaseStore;
  selectRelease?: (pool: readonly CanaryRelease[], request: CanaryRequestContext) => string | null;
  /** Receives the runs drawn into a canary's live-traffic sample. */
  sampled?: SampledLiveRun[];
} = {}) {
  db = buildTestDb();
  for (const org of ['org-a', 'org-b']) {
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, '2026-01-01', '2026-01-01')").run(org, org, org);
  }
  const traces = {
    startRun: vi.fn(() => ({ id: 'trace-1' })),
    finalize: vi.fn(),
  };
  const records = { create: vi.fn() };
  const runner = { execute: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => COMPLETED_TRACE) };
  queue = startManifestRunQueue(db, (runQueue) => new ExecutionService(
    overrides.manifests ?? { findByHashInOrg: vi.fn(() => manifest) },
    overrides.releases ?? { findActiveByManifestHashInOrg: vi.fn(() => [{ id: 'release-1', canaryPercent: 100, capabilityVersionId: null }]) },
    traces,
    records,
    runner,
    overrides.selectRelease ?? vi.fn(() => 'release-1'),
    runQueue,
    undefined, undefined, undefined, undefined, undefined, undefined,
    overrides.sampled ? { score: async (run) => { overrides.sampled!.push(run); } } : undefined,
  ));
  return { service: queue.service, jobs: queue.jobs, traces, records, runner };
}

describe('ExecutionService canary routing', () => {
  const STABLE = { id: 'stable', canaryPercent: 0, capabilityVersionId: 'version-1' };
  const CANARY: { id: string; canaryPercent: number; capabilityVersionId: string; segmentExpr: string; liveSampleRate?: number; manifestHash: string } = {
    id: 'canary', canaryPercent: 30, capabilityVersionId: 'version-2', segmentExpr: 'user == "beta-tester"', manifestHash: 'hash-2',
  };
  const releases = (canaries = [CANARY]): ExecutionReleaseStore => ({
    findActiveByManifestHashInOrg: vi.fn(() => [STABLE]),
    findCanariesOfReleaseInOrg: vi.fn(() => canaries),
  });
  /** Routes with the real rule and a fixed draw, so the outcome depends only on the request. */
  const drawing = (draw: number) => (pool: readonly CanaryRelease[], request: CanaryRequestContext) => selectByCanary(pool, request, () => draw);
  const start = (service: ExecutionService, routing: CanaryRequestContext) =>
    service.start('hash-1', 'org-a', { executionId: crypto.randomUUID(), inputs: {}, environment: 'prod', routing });

  it('runs the canary\'s own manifest, as its release and version, for a request in its segment', async () => {
    const { service } = dependencies({ releases: releases(), selectRelease: drawing(0.1) });
    const started = await start(service, { organizationId: 'org-a', userId: 'beta-tester' });
    expect(started).toMatchObject({ kind: 'queued', pickedReleaseId: 'canary' });
    if (started.kind !== 'queued') throw new Error('not queued');
    expect(started.job.manifestRun).toMatchObject({ manifestHash: 'hash-2', releaseId: 'canary', capabilityVersionId: 'version-2' });
  });

  it('keeps a request outside the segment on the stable release', async () => {
    const outside = dependencies({ releases: releases(), selectRelease: drawing(0.1) });
    const elsewhere = await start(outside.service, { organizationId: 'org-a', userId: 'someone-else' });
    if (elsewhere.kind !== 'queued') throw new Error('not queued');
    expect(elsewhere.job.manifestRun).toMatchObject({ manifestHash: 'hash-1', releaseId: 'stable', capabilityVersionId: 'version-1' });
  });

  it('keeps a request above the canary percent on the stable release', async () => {
    const { service } = dependencies({ releases: releases(), selectRelease: drawing(0.3) });
    expect(await start(service, { organizationId: 'org-a', userId: 'beta-tester' })).toMatchObject({ kind: 'queued', pickedReleaseId: 'stable' });
  });

  describe('live-traffic sample', () => {
    const sampledCanary = (liveSampleRate: number) => releases([{ ...CANARY, liveSampleRate }]);
    const run = (service: ExecutionService, routing: CanaryRequestContext, preview = false) =>
      service.run('hash-1', 'org-a', { executionId: crypto.randomUUID(), inputs: { input: 'hi' }, environment: 'prod', routing, preview });

    it('draws a run the canary served onto its canary arm, and hands it to scoring with its trace once it ends', async () => {
      const sampled: SampledLiveRun[] = [];
      const { service, jobs } = dependencies({ releases: sampledCanary(1), selectRelease: drawing(0.1), sampled });
      const ran = await run(service, { organizationId: 'org-a', userId: 'beta-tester' });
      expect(ran).toMatchObject({ kind: 'success', pickedReleaseId: 'canary' });
      expect(sampled).toEqual([expect.objectContaining({
        organizationId: 'org-a', servedReleaseId: 'canary', sample: { canaryReleaseId: 'canary', arm: 'canary' }, inputs: { input: 'hi' },
        trace: expect.objectContaining({ status: 'completed' }),
      })]);
      expect(jobs.get('org-a', sampled[0]!.executionJobId)).toMatchObject({ manifestRun: { liveSample: { canaryReleaseId: 'canary', arm: 'canary' } } });
    });

    it('draws a stable run for a request in the canary\'s segment onto its stable arm, and never one outside the segment', async () => {
      const sampled: SampledLiveRun[] = [];
      const { service } = dependencies({ releases: sampledCanary(1), selectRelease: drawing(0.9), sampled });
      await run(service, { organizationId: 'org-a', userId: 'beta-tester' });
      await run(service, { organizationId: 'org-a', userId: 'someone-else' });
      expect(sampled.map((entry) => ({ served: entry.servedReleaseId, sample: entry.sample }))).toEqual([
        { served: 'stable', sample: { canaryReleaseId: 'canary', arm: 'stable' } },
      ]);
    });

    it('draws nothing at a rate of 0, and never a preview', async () => {
      const sampled: SampledLiveRun[] = [];
      const off = dependencies({ releases: sampledCanary(0), selectRelease: drawing(0.1), sampled });
      await run(off.service, { organizationId: 'org-a', userId: 'beta-tester' });
      await queue?.stop();
      db?.close();
      const previewing = dependencies({ releases: sampledCanary(1), selectRelease: drawing(0.1), sampled });
      await run(previewing.service, { organizationId: 'org-a', userId: 'beta-tester' }, true);
      expect(sampled).toEqual([]);
    });
  });

  it('leaves a canary whose manifest is not stored out of routing', async () => {
    const { service } = dependencies({
      manifests: { findByHashInOrg: vi.fn((hash: string) => (hash === 'hash-1' ? manifest : null)) },
      releases: releases(),
      selectRelease: drawing(0),
    });
    expect(await start(service, { organizationId: 'org-a', userId: 'beta-tester' })).toMatchObject({ kind: 'queued', pickedReleaseId: 'stable' });
  });
});

describe('ExecutionService', () => {
  it('does not invoke infrastructure when the manifest is outside the organization', async () => {
    const deps = dependencies({ manifests: { findByHashInOrg: vi.fn(() => null) } });

    await expect(deps.service.run('hash-1', 'org-b', {
      executionId: 'execution-1',
      inputs: {},
      environment: 'prod',
    })).resolves.toEqual({ kind: 'manifest-not-found' });
    expect(deps.runner.execute).not.toHaveBeenCalled();
    expect(deps.traces.startRun).not.toHaveBeenCalled();
  });

  it('returns a no-active-release result without opening a trace', async () => {
    const deps = dependencies({ releases: { findActiveByManifestHashInOrg: vi.fn(() => []) }, selectRelease: () => null });

    await expect(deps.service.run('hash-1', 'org-a', {
      executionId: 'execution-1',
      inputs: {},
      environment: 'prod',
    })).resolves.toEqual({ kind: 'no-active-release' });
    expect(deps.traces.startRun).not.toHaveBeenCalled();
    expect(deps.jobs.metrics('org-a')).toMatchObject({ queued: 0, running: 0 });
  });

  it('coordinates execution, trace finalization, and persistence', async () => {
    const deps = dependencies();
    const result = await deps.service.run('hash-1', 'org-a', {
      executionId: 'execution-1',
      inputs: { prompt: 'hello' },
      environment: 'prod',
      traceId: 'trace-external',
    });

    expect(result.kind).toBe('success');
    expect(deps.traces.startRun).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-a' }));
    expect(deps.runner.execute).toHaveBeenCalledWith(
      'hash-1',
      manifest,
      expect.objectContaining({ traceRunId: 'trace-1', traceId: 'trace-external' }),
    );
    expect(deps.traces.finalize).toHaveBeenCalledWith('trace-1', 'success', { tokens: 12, costUsd: 0.01 });
    expect(deps.records.create).toHaveBeenCalledWith(expect.objectContaining({ traceId: 'trace-external' }));
    expect(deps.records.create).toHaveBeenCalledTimes(1);
    // The run is a durable job under the execution id, with the release it was routed to.
    expect(deps.jobs.get('org-a', 'execution-1')).toMatchObject({
      kind: 'manifest-run',
      state: 'completed',
      manifestRun: { manifestHash: 'hash-1', environment: 'prod', releaseId: 'release-1', preview: false, traceId: 'trace-external' },
    });
  });

  it('carries a run\'s memory and run budget through the durable job to the executor', async () => {
    const deps = dependencies();
    const result = await deps.service.run('hash-1', 'org-a', {
      executionId: 'execution-2', inputs: { prompt: 'again' }, environment: 'prod', memory: ['Your last result missed the order number.'], maxCostUsd: 0.03,
    });
    expect(result.kind).toBe('success');
    expect(deps.runner.execute).toHaveBeenCalledWith('hash-1', manifest, expect.objectContaining({ memory: ['Your last result missed the order number.'], maxCostUsd: 0.03 }));
    expect(deps.jobs.get('org-a', 'execution-2')).toMatchObject({ manifestRun: { memory: ['Your last result missed the order number.'], maxCostUsd: 0.03 } });

    // A run that asks for neither carries neither, so older jobs and ordinary runs are unchanged.
    await deps.service.run('hash-1', 'org-a', { executionId: 'execution-3', inputs: {}, environment: 'prod' });
    const plain = deps.runner.execute.mock.calls.at(-1)?.[2];
    expect(plain).not.toHaveProperty('memory');
    expect(plain).not.toHaveProperty('maxCostUsd');
  });

  it('returns a failed run\'s trace and ends its job failed without retrying', async () => {
    const deps = dependencies();
    deps.runner.execute.mockResolvedValue({ ...COMPLETED_TRACE, status: 'failed', error: 'node blocked by guardrail' });

    const result = await deps.service.run('hash-1', 'org-a', { executionId: 'execution-1', inputs: {}, environment: 'prod' });

    expect(result).toMatchObject({ kind: 'success', trace: { status: 'failed', error: 'node blocked by guardrail' } });
    expect(deps.runner.execute).toHaveBeenCalledTimes(1);
    expect(deps.jobs.get('org-a', 'execution-1')).toMatchObject({ state: 'failed', error: 'node blocked by guardrail' });
    expect(deps.records.create).toHaveBeenCalledTimes(1);
  });

  it('retries a run that failed on a transient error and writes one record, for the attempt that ended it', async () => {
    const deps = dependencies();
    deps.runner.execute
      .mockResolvedValueOnce({ ...COMPLETED_TRACE, status: 'failed', error: 'provider overloaded', retryable: true })
      .mockResolvedValueOnce(COMPLETED_TRACE);

    const result = await deps.service.run('hash-1', 'org-a', { executionId: 'execution-1', inputs: {}, environment: 'prod' });

    expect(result).toMatchObject({ kind: 'success', trace: { status: 'completed' } });
    expect(deps.runner.execute).toHaveBeenCalledTimes(2);
    expect(deps.records.create).toHaveBeenCalledTimes(1);
    expect(deps.records.create).toHaveBeenCalledWith(expect.objectContaining({ error: '' }));
    expect(deps.jobs.listAttempts('org-a', 'execution-1').map((attempt) => attempt.outcome)).toEqual(['retried', 'completed']);
  });

  it('cancels the run when the caller goes away', async () => {
    const deps = dependencies();
    const caller = new AbortController();
    deps.runner.execute.mockImplementation(async (...args: unknown[]) => {
      const { signal } = args[2] as { signal: AbortSignal };
      caller.abort();
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      return { ...COMPLETED_TRACE, status: 'cancelled' };
    });

    const result = await deps.service.run('hash-1', 'org-a', { executionId: 'execution-1', inputs: {}, environment: 'prod', signal: caller.signal });

    expect(result).toEqual({ kind: 'cancelled' });
    expect(deps.jobs.get('org-a', 'execution-1').state).toBe('cancelled');
  });

  it('finalizes a failed trace before rethrowing runner errors', async () => {
    const deps = dependencies();
    const failure = new Error('executor unavailable');
    deps.runner.execute.mockRejectedValue(failure);

    await expect(deps.service.run('hash-1', 'org-a', {
      executionId: 'execution-1',
      inputs: {},
      environment: 'prod',
    })).rejects.toThrow('executor unavailable');
    expect(deps.traces.finalize).toHaveBeenCalledWith('trace-1', 'error', { tokens: 0, costUsd: 0 });
    expect(deps.records.create).toHaveBeenCalledWith(expect.objectContaining({
      outputs: '{}',
      error: 'executor unavailable',
      traceId: 'execution-1',
      environment: 'prod',
    }));
  });

  it('truncates provider errors before persisting failed execution evidence', async () => {
    const deps = dependencies();
    deps.runner.execute.mockRejectedValue(new Error('x'.repeat(2_500)));

    await expect(deps.service.run('hash-1', 'org-a', {
      executionId: 'execution-1',
      inputs: { prompt: 'hello' },
      environment: 'prod',
    })).rejects.toThrow();

    const record = deps.records.create.mock.calls[0]?.[0] as { error: string };
    expect(record.error).toHaveLength(2_001);
    expect(record.error.endsWith('…')).toBe(true);
  });
});
