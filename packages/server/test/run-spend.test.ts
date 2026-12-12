import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { Model, type BaseModelConfig, type Message, type ModelStreamEvent } from '@strands-agents/sdk';
import type { ExecuteOptions, ExecutionTrace } from '../src/agents/executor/index.js';
import { selectByCanary } from '../src/application/canary-routing.js';
import { DurableExecutionWorker } from '../src/application/durable-execution-worker.js';
import type { AttemptSpend, ModelAdapter } from '../src/application/execution-ports.js';
import { ExecutionService } from '../src/application/execution-service.js';
import { durableStewardRunner, type StewardRunSpend } from '../src/application/intent-outcome-service.js';
import { ExecutionCheckpointRepo } from '../src/repos/execution-checkpoint.js';
import { ExecutionJobRepo, type RunSpend } from '../src/repos/execution-job.js';
import { ExecutionRepo } from '../src/repos/execution.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { ProviderError } from '../src/llm/provider-error.js';
import { computeCostUsd } from '../src/llm/pricing.js';
import { modelToolName } from '../src/tools/model-tool-name.js';
import { TraceRepo } from '../src/repos/trace.js';
import { buildTestDb } from './helpers/db.js';
import { buildExecutorHarness, buildTool, buildToolRegistry, HARNESS_ORG, withTool } from './helpers/executor-harness.js';
import { HangingModel } from './helpers/hanging-model.js';
import { buildLeafManifest, buildManifest, buildSubCapability, storeManifest } from './helpers/manifest.js';
import { startManifestRunQueue, type ManifestRunQueueHarness } from './helpers/manifest-run-queue.js';

const ORG = 'org-spend';
const AT = '2026-12-13T00:00:00Z';

function seedOrg(db: Database.Database, id: string): void {
  db.prepare('INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, id, id, AT, AT);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Everything the cost-cap ledger holds, and the part of it booked as estimates. */
const ledgerSpend = (db: Database.Database) => new SqliteCostLedger(db).spendBetween(0, Number.MAX_SAFE_INTEGER);

/** Resolves once `signal` aborts. */
const untilAborted = (signal: AbortSignal | undefined): Promise<void> => new Promise((resolve) => {
  if (!signal || signal.aborted) return resolve();
  signal.addEventListener('abort', () => resolve(), { once: true });
});

/** Queue a manifest-run job of the organization and return its id. */
function enqueueRun(jobs: ExecutionJobRepo, organizationId = ORG): string {
  const id = randomUUID();
  jobs.enqueue({
    id, organizationId, manifestRun: { manifestHash: 'h', environment: 'dev', releaseId: null, preview: true, traceId: null },
    inputHash: 'x', inputJson: '{}', idempotencyKey: `run:${id}`,
  });
  return id;
}

describe('what an attempt reports spending', () => {
  it('reports a model call\'s reservation before the call is made, and what it settled once it returned', async () => {
    const db = buildTestDb();
    try {
      const reports: AttemptSpend[] = [];
      const node = buildSubCapability('n1');
      const manifest = buildManifest([node]);
      const seenDuringCall: AttemptSpend[] = [];
      const adapter: ModelAdapter = {
        provider: '*',
        invoke: async () => {
          // What the attempt had recorded when the provider was called.
          seenDuringCall.push(reports.at(-1) ?? { spentUsd: -1, inFlightUsd: -1 });
          return { text: 'done', promptTokens: 10, completionTokens: 5, costUsd: 0.0003 };
        },
      };
      const { executor } = buildExecutorHarness({
        modelAdapter: adapter,
        costCap: { perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger: new SqliteCostLedger(db) },
      });
      const trace = await executor.execute('hash', manifest, { executionId: 'run-1', inputs: { input: 'x' }, organizationId: HARNESS_ORG, onSpend: (spend) => reports.push(spend) });

      expect(trace.status).toBe('completed');
      expect(seenDuringCall).toHaveLength(1);
      expect(seenDuringCall[0]?.spentUsd).toBe(0);
      expect(seenDuringCall[0]?.inFlightUsd).toBeGreaterThan(0);
      expect(reports.at(-1)).toEqual({ spentUsd: 0.0003, inFlightUsd: 0 });
    } finally {
      db.close();
    }
  });
});

/** Cost caps wide enough for every test call, booked in `db`'s ledger. */
const wideCaps = (db: Database.Database) => ({ perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger: new SqliteCostLedger(db) });

/**
 * A Strands model whose first call asks for the `lookup` tool, reporting
 * `usage` for it, and whose later calls answer `done`.
 */
class LookupOnceModel extends Model<BaseModelConfig> {
  private config: BaseModelConfig = { modelId: 'claude-haiku-5-5' };
  calls = 0;

  constructor(private readonly usage: { inputTokens: number; outputTokens: number }) {
    super();
  }

  updateConfig(modelConfig: BaseModelConfig): void {
    this.config = { ...this.config, ...modelConfig };
  }

  getConfig(): BaseModelConfig {
    return this.config;
  }

  async *stream(_messages: Message[]): AsyncIterable<ModelStreamEvent> {
    this.calls += 1;
    yield { type: 'modelMessageStartEvent', role: 'assistant' };
    if (this.calls === 1) {
      yield { type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', name: modelToolName('lookup'), toolUseId: 'call-1' } };
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: '{}' } };
      yield { type: 'modelContentBlockStopEvent' };
      yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' };
    } else {
      yield { type: 'modelContentBlockStartEvent' };
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: 'done' } };
      yield { type: 'modelContentBlockStopEvent' };
      yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' };
    }
    yield { type: 'modelMetadataEvent', usage: { ...this.usage, totalTokens: this.usage.inputTokens + this.usage.outputTokens } };
  }
}

describe('a model call a cancel cut off', () => {
  it('is charged its reservation on the direct-adapter path: in the attempt\'s spend, the trace and the cost-cap ledger', async () => {
    const db = buildTestDb();
    try {
      const reports: AttemptSpend[] = [];
      const controller = new AbortController();
      const adapter: ModelAdapter = {
        provider: '*',
        invoke: async (request) => {
          controller.abort();
          await untilAborted(request.signal);
          throw new Error('aborted');
        },
      };
      const { executor } = buildExecutorHarness({ modelAdapter: adapter, costCap: wideCaps(db) });
      const manifest = buildManifest([buildSubCapability('n1')]);
      const trace = await executor.execute('hash', manifest, { executionId: 'run-cut', inputs: { input: 'x' }, organizationId: HARNESS_ORG, signal: controller.signal, onSpend: (spend) => reports.push(spend) });

      const reserved = reports[0]?.inFlightUsd ?? 0;
      expect(reserved).toBeGreaterThan(0);
      expect(trace.status).toBe('cancelled');
      expect(reports.at(-1)).toEqual({ spentUsd: expect.closeTo(reserved, 12), inFlightUsd: 0 });
      expect(trace.totalCost).toBeCloseTo(reserved, 12);
      expect(trace.nodeResults['n1']?.costUsd).toBeCloseTo(reserved, 12);
      expect(new SqliteCostLedger(db).todayUsed(HARNESS_ORG)).toBeCloseTo(reserved, 12);
      // The provider reported no usage for it, so the ledger marks the whole amount as an estimate.
      expect(ledgerSpend(db)).toEqual({ totalUsd: expect.closeTo(reserved, 12), estimatedUsd: expect.closeTo(reserved, 12) });
    } finally {
      db.close();
    }
  });

  it('is not charged when it was still queued for a provider slot and never sent', async () => {
    const db = buildTestDb();
    try {
      const reports: AttemptSpend[] = [];
      const controller = new AbortController();
      let sent = 0;
      const adapter: ModelAdapter = {
        provider: '*',
        invoke: async (request) => {
          sent += 1;
          controller.abort();
          await untilAborted(request.signal);
          throw new Error('aborted');
        },
      };
      // One provider slot: the second node's call waits behind the first, and the cancel lands while it waits.
      const { executor } = buildExecutorHarness({ modelAdapter: adapter, costCap: wideCaps(db), providerConcurrencyLimit: 1 });
      const manifest = buildManifest([buildSubCapability('n1'), buildSubCapability('n2')], [], { runtime: { ...buildManifest([]).runtime, concurrencyLimit: 2 } });
      const trace = await executor.execute('hash', manifest, { executionId: 'run-queued', inputs: { input: 'x' }, organizationId: HARNESS_ORG, signal: controller.signal, onSpend: (spend) => reports.push(spend) });

      expect(sent).toBe(1);
      expect(trace.status).toBe('cancelled');
      const oneReservation = reports[0]?.inFlightUsd ?? 0;
      expect(reports[1]?.inFlightUsd).toBeCloseTo(2 * oneReservation, 12);
      expect(reports.at(-1)).toEqual({ spentUsd: expect.closeTo(oneReservation, 12), inFlightUsd: 0 });
      expect(new SqliteCostLedger(db).todayUsed(HARNESS_ORG)).toBeCloseTo(oneReservation, 12);
    } finally {
      db.close();
    }
  });

  it('is charged what the provider billed for it, not its reservation as well, when the provider reports its cost', async () => {
    const db = buildTestDb();
    try {
      const reports: AttemptSpend[] = [];
      const controller = new AbortController();
      const billedUsd = 0.00001;
      const adapter: ModelAdapter = {
        provider: '*',
        invoke: async () => {
          controller.abort();
          throw new ProviderError({ provider: 'anthropic', kind: 'refusal', message: 'declined', billed: { costUsd: billedUsd, promptTokens: 7, completionTokens: 3 } });
        },
      };
      const { executor } = buildExecutorHarness({ modelAdapter: adapter, costCap: wideCaps(db) });
      const manifest = buildManifest([buildSubCapability('n1')]);
      const trace = await executor.execute('hash', manifest, { executionId: 'run-billed', inputs: { input: 'x' }, organizationId: HARNESS_ORG, signal: controller.signal, onSpend: (spend) => reports.push(spend) });

      expect(reports[0]?.inFlightUsd).toBeGreaterThan(billedUsd);
      expect(reports.at(-1)).toEqual({ spentUsd: billedUsd, inFlightUsd: 0 });
      expect(trace.totalCost).toBe(billedUsd);
      expect(trace.totalTokens).toBe(10);
      expect(new SqliteCostLedger(db).todayUsed(HARNESS_ORG)).toBeCloseTo(billedUsd, 12);
      expect(ledgerSpend(db).estimatedUsd).toBe(0);
    } finally {
      db.close();
    }
  });

  it('is charged its reservation on the Strands tool-loop path, where the SDK ends the cancelled loop as a normal result', async () => {
    const db = buildTestDb();
    try {
      const reports: AttemptSpend[] = [];
      const controller = new AbortController();
      const hanging = new HangingModel();
      // No model adapter: the node runs on the Strands tool loop, whose call hangs until the cancel.
      const { executor } = buildExecutorHarness({ modelFactory: () => hanging, costCap: wideCaps(db) });
      const manifest = buildManifest([buildSubCapability('n1')]);
      const run = executor.execute('hash', manifest, { executionId: 'run-loop-cut', inputs: { input: 'x' }, organizationId: HARNESS_ORG, signal: controller.signal, onSpend: (spend) => reports.push(spend) });
      for (let poll = 0; poll < 400 && hanging.calls === 0; poll += 1) await sleep(5);
      expect(hanging.calls).toBe(1);
      controller.abort();
      const trace = await run;

      expect(trace.status).toBe('cancelled');
      expect(hanging.signals[0]?.aborted).toBe(true);
      const reserved = reports[0]?.inFlightUsd ?? 0;
      expect(reserved).toBeGreaterThan(0);
      expect(reports.at(-1)).toEqual({ spentUsd: expect.closeTo(reserved, 12), inFlightUsd: 0 });
      expect(trace.totalCost).toBeCloseTo(reserved, 12);
      expect(new SqliteCostLedger(db).todayUsed(HARNESS_ORG)).toBeCloseTo(reserved, 12);
      expect(ledgerSpend(db).estimatedUsd).toBeCloseTo(reserved, 12);
    } finally {
      db.close();
    }
  });

  it('is not charged on the tool-loop path when the cancel lands while a tool runs, with no model call in flight', async () => {
    const db = buildTestDb();
    try {
      const reports: AttemptSpend[] = [];
      const controller = new AbortController();
      const usage = { inputTokens: 200, outputTokens: 20 };
      const model = new LookupOnceModel(usage);
      const lookup = buildTool('lookup', () => {
        controller.abort();
        return 'ok';
      });
      const { registry, authorizer } = buildToolRegistry([lookup]);
      const { executor } = buildExecutorHarness({ modelFactory: () => model, costCap: wideCaps(db) });
      const manifest = buildManifest([withTool(buildSubCapability('n1'), 'lookup')]);
      const trace = await executor.execute('hash', manifest, {
        executionId: 'run-tool-cut', inputs: { input: 'x' }, organizationId: HARNESS_ORG, signal: controller.signal,
        toolRegistry: registry, toolAuthorizer: authorizer, onSpend: (spend) => reports.push(spend),
      });

      const metered = computeCostUsd('claude-haiku-5-5', usage) ?? 0;
      expect(metered).toBeGreaterThan(0);
      expect(lookup.calls).toHaveLength(1);
      expect(model.calls).toBe(1);
      expect(trace.status).toBe('cancelled');
      expect(reports[0]?.inFlightUsd).toBeGreaterThan(metered);
      expect(reports.at(-1)).toEqual({ spentUsd: expect.closeTo(metered, 12), inFlightUsd: 0 });
      expect(trace.totalCost).toBeCloseTo(metered, 12);
      expect(new SqliteCostLedger(db).todayUsed(HARNESS_ORG)).toBeCloseTo(metered, 12);
      expect(ledgerSpend(db).estimatedUsd).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe('a run that fails while other nodes are still running', () => {
  it('stops them and rejects only once each has settled its spend, so its last report covers every node', async () => {
    const db = buildTestDb();
    try {
      const reports: AttemptSpend[] = [];
      let slowStopped = false;
      const adapter: ModelAdapter = {
        provider: '*',
        invoke: async (request) => {
          if (request.input.includes('fast')) throw new Error('provider rejected the request');
          // In flight until the run stops it, or long after the run has failed.
          await Promise.race([untilAborted(request.signal), sleep(300)]);
          slowStopped = request.signal?.aborted ?? false;
          // Letting go of a request takes the provider client a moment.
          await sleep(20);
          throw new Error('aborted');
        },
      };
      const { executor, hub } = buildExecutorHarness({ modelAdapter: adapter, costCap: wideCaps(db) });
      // A listener that breaks on a node's failure makes the executor itself throw.
      hub.subscribe(HARNESS_ORG, {
        id: 'broken',
        send: (event) => {
          if ((event.data as { kind?: string }).kind === 'node_failed') throw new Error('listener broke');
        },
        close: () => undefined,
      });
      // Each node's instructions name it, so the adapter can tell their calls apart.
      const named = (id: string) => {
        const base = buildSubCapability(id);
        return { ...base, manifest: { ...base.manifest, prompt: { ...base.manifest.prompt, systemPrompt: id } } };
      };
      const slow = named('slow');
      const fast = named('fast');
      const manifest = buildManifest([slow, fast], [], { runtime: { ...buildManifest([]).runtime, concurrencyLimit: 2 } });
      let reportsAtReject = -1;
      const run = executor.execute('hash', manifest, { executionId: 'run-halt', inputs: { input: 'x' }, organizationId: HARNESS_ORG, onSpend: (spend) => reports.push(spend) })
        .catch((error: unknown) => {
          reportsAtReject = reports.length;
          throw error;
        });

      await expect(run).rejects.toThrow('listener broke');
      expect(slowStopped).toBe(true);
      const slowReserved = reports[0]?.inFlightUsd ?? 0;
      expect(slowReserved).toBeGreaterThan(0);
      // The slow node's cut-off call is in the last report made before the run rejected: nothing is left in flight.
      expect(reports).toHaveLength(reportsAtReject);
      expect(reports.at(-1)?.inFlightUsd).toBe(0);
      expect(reports.at(-1)?.spentUsd).toBeCloseTo(slowReserved, 12);
      await sleep(350);
      expect(reports).toHaveLength(reportsAtReject);
      expect(new SqliteCostLedger(db).todayUsed(HARNESS_ORG)).toBeCloseTo(slowReserved, 12);
    } finally {
      db.close();
    }
  });
});

describe('a run\'s recorded spend', () => {
  let db: Database.Database;
  let jobs: ExecutionJobRepo;

  beforeEach(() => {
    db = buildTestDb();
    seedOrg(db, ORG);
    seedOrg(db, 'org-other');
    jobs = new ExecutionJobRepo(db);
  });
  afterEach(() => db.close());

  it('sums every attempt\'s settled spend and in-flight reservations, and is settled only once the run stopped and every attempt returned', () => {
    const id = enqueueRun(jobs);
    expect(jobs.runSpend(ORG, id)).toEqual({ spentUsd: 0, settled: false });
    const first = jobs.claimNext('w1', 60_000);
    expect(first?.attempts).toBe(1);
    jobs.reportAttemptSpend(id, 1, { spentUsd: 0.002, inFlightUsd: 0.001 });
    jobs.transition(ORG, id, 'running', 'queued', { lease: { owner: 'w1', attempt: 1 } });
    jobs.claimNext('w2', 60_000);
    jobs.reportAttemptSpend(id, 2, { spentUsd: 0.004, inFlightUsd: 0.003 });
    expect(jobs.runSpend(ORG, id)).toEqual({ spentUsd: expect.closeTo(0.01, 12), settled: false });

    // Cancelled while attempt 2 still winds down: not settled until it returns.
    jobs.cancel(ORG, id);
    expect(jobs.runSpend(ORG, id)?.settled).toBe(false);
    jobs.reportAttemptSpend(id, 2, { spentUsd: 0.005, inFlightUsd: 0 });
    jobs.settleAttemptSpend(id, 2);
    // Attempt 1 never returned: it is not settled either.
    expect(jobs.runSpend(ORG, id)?.settled).toBe(false);
    jobs.settleAttemptSpend(id, 1);
    expect(jobs.runSpend(ORG, id)).toEqual({ spentUsd: expect.closeTo(0.008, 12), settled: true });
    // A settled attempt's record is final.
    jobs.reportAttemptSpend(id, 2, { spentUsd: 0, inFlightUsd: 0 });
    expect(jobs.runSpend(ORG, id)?.spentUsd).toBeCloseTo(0.008, 12);
  });

  it('counts an attempt whose lease lapsed as settled, keeping the reservations it last reported', async () => {
    const id = enqueueRun(jobs);
    jobs.claimNext('w1', 1);
    jobs.reportAttemptSpend(id, 1, { spentUsd: 0.001, inFlightUsd: 0.002 });
    await sleep(5);
    jobs.requeueExpired();
    jobs.claimNext('w2', 60_000);
    jobs.settleAttemptSpend(id, 2);
    jobs.transition(ORG, id, 'running', 'failed', { lease: { owner: 'w2', attempt: 2 } });
    expect(jobs.runSpend(ORG, id)).toEqual({ spentUsd: expect.closeTo(0.003, 12), settled: true });
  });

  it('settles a run cancelled before it was claimed at nothing, and keeps another organization\'s run from being read', () => {
    const id = enqueueRun(jobs);
    jobs.cancel(ORG, id, 'admin-1');
    expect(jobs.runSpend(ORG, id)).toEqual({ spentUsd: 0, settled: true });
    expect(jobs.runSpend('org-other', id)).toBeNull();
    expect(jobs.cancelledBy(ORG, id)).toBe('admin-1');
    expect(jobs.cancelledBy('org-other', id)).toBeNull();
  });

  it('is recorded by the worker as the attempt reports it, and marked settled once the handler returns', async () => {
    const id = enqueueRun(jobs);
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let reported: () => void = () => undefined;
    const hasReported = new Promise<void>((resolve) => { reported = resolve; });
    const worker = new DurableExecutionWorker(jobs, {
      run: async (_job, context) => {
        context.reportSpend?.({ spentUsd: 0.001, inFlightUsd: 0.004 });
        reported();
        await Promise.race([released, untilAborted(context.signal)]);
        // Winding down after the cancel: the call in flight settles for less than it reserved.
        await sleep(30);
        context.reportSpend?.({ spentUsd: 0.003, inFlightUsd: 0 });
        return {};
      },
    }, { workerId: 'w', maxConcurrency: 1, pollMs: 2, leaseMs: 2_000, maxBackoffMs: 1, random: () => 0 }, new ExecutionCheckpointRepo(db));
    worker.start();
    try {
      await hasReported;
      expect(jobs.runSpend(ORG, id)).toEqual({ spentUsd: expect.closeTo(0.005, 12), settled: false });
      worker.cancel(ORG, id);
      expect(jobs.runSpend(ORG, id)).toEqual({ spentUsd: expect.closeTo(0.005, 12), settled: false });
      for (let poll = 0; poll < 200 && !jobs.runSpend(ORG, id)?.settled; poll += 1) await sleep(5);
      expect(jobs.runSpend(ORG, id)).toEqual({ spentUsd: expect.closeTo(0.003, 12), settled: true });
    } finally {
      release();
      await worker.stop();
    }
  });

  it('never marks settled an attempt one of whose reports could not be recorded', async () => {
    class FailingReports extends ExecutionJobRepo {
      override reportAttemptSpend(jobId: string, attempt: number, spend: AttemptSpend): void {
        if (spend.spentUsd > 0.001) throw new Error('database is locked');
        super.reportAttemptSpend(jobId, attempt, spend);
      }
    }
    const failing = new FailingReports(db);
    const id = enqueueRun(failing);
    const worker = new DurableExecutionWorker(failing, {
      run: async (_job, context) => {
        context.reportSpend?.({ spentUsd: 0.001, inFlightUsd: 0 });
        context.reportSpend?.({ spentUsd: 0.002, inFlightUsd: 0 });
        context.reportSpend?.({ spentUsd: 0.001, inFlightUsd: 0 });
        return {};
      },
    }, { workerId: 'w', maxConcurrency: 1, pollMs: 2, leaseMs: 2_000, maxBackoffMs: 1, random: () => 0 });
    worker.start();
    try {
      for (let poll = 0; poll < 200 && failing.get(ORG, id).state !== 'completed'; poll += 1) await sleep(5);
      await sleep(20);
      expect(failing.get(ORG, id).state).toBe('completed');
      expect(failing.runSpend(ORG, id)).toEqual({ spentUsd: expect.closeTo(0.001, 12), settled: false });
    } finally {
      await worker.stop();
    }
  });
});

describe('what the Steward is charged for a run that stopped without a trace', () => {
  const options = { executionId: 'e1', inputs: {}, organizationId: 'org-a', maxCostUsd: 0.02 };
  /** A spend source that reads `readings` in turn, then repeats the last. */
  const spendOf = (...readings: Array<RunSpend | null>): StewardRunSpend & { reads: number } => {
    const source = {
      reads: 0,
      runSpend: () => readings[Math.min(source.reads++, readings.length - 1)] ?? null,
    };
    return source;
  };
  const cancelled = async () => ({ kind: 'cancelled' as const });

  it('charges a cancelled run what it spent once its attempts stopped, not its budget nor what it had in flight', async () => {
    const spend = spendOf({ spentUsd: 0.009, settled: false }, { spentUsd: 0.004, settled: true });
    const trace = await durableStewardRunner({ run: cancelled }, 'dev', { spend, pollMs: 1 }).execute('h', options);
    expect(trace).toEqual({ status: 'cancelled', totalCost: 0.004, error: 'cancelled', nodeResults: {} });
    expect(spend.reads).toBe(2);
  });

  it('charges a run that failed without a trace, as one its time limit stopped does, what it spent', async () => {
    const { ManifestRunFailedError } = await import('../src/application/execution-service.js');
    const trace = await durableStewardRunner({ run: async () => { throw new ManifestRunFailedError('execution exceeded maximum duration'); } }, 'dev', { spend: spendOf({ spentUsd: 0.006, settled: true }) }).execute('h', options);
    expect(trace).toMatchObject({ status: 'failed', totalCost: 0.006, error: 'execution exceeded maximum duration' });
  });

  it('charges a run whose attempts did not stop in time, or whose spend is unknown, its budget or what it recorded, whichever is more', async () => {
    const charge = (reading: RunSpend | null) => durableStewardRunner({ run: cancelled }, 'dev', { spend: spendOf(reading), settleWaitMs: 15, pollMs: 1 }).execute('h', options);
    expect((await charge({ spentUsd: 0.001, settled: false })).totalCost).toBe(0.02);
    expect((await charge({ spentUsd: 0.03, settled: false })).totalCost).toBe(0.03);
    expect((await charge(null)).totalCost).toBe(0.02);
  });

  it('charges a paused run its whole budget, since it can be resumed and spend it', async () => {
    const spend = spendOf({ spentUsd: 0.001, settled: true });
    const trace = await durableStewardRunner({ run: async () => ({ kind: 'paused' as const, executionJobId: 'j', reason: 'awaiting a grant' }) }, 'dev', { spend }).execute('h', options);
    expect(trace).toMatchObject({ status: 'failed', totalCost: 0.02 });
    expect(spend.reads).toBe(0);
  });
});

describe('a durable run a cancel or time limit stops', () => {
  let db: Database.Database;
  let runQueue: ManifestRunQueueHarness<ExecutionService>;
  let manifestHash: string;
  let started: () => void;
  let running: Promise<void>;

  /** The run reports what it reserved and spent as the executor does, holds until stopped, and settles for less than it reserved. */
  const execute = async (hash: string, _manifest: unknown, options: ExecuteOptions): Promise<ExecutionTrace> => {
    options.onSpend?.({ spentUsd: 0.002, inFlightUsd: 0.005 });
    started();
    await untilAborted(options.signal);
    await sleep(40);
    options.onSpend?.({ spentUsd: 0.003, inFlightUsd: 0 });
    return {
      executionId: options.executionId, manifestHash: hash, status: 'cancelled', startedAt: AT, endedAt: AT,
      nodeResults: { root: { nodeId: 'root', status: 'cancelled', output: '', latencyMs: 1, costUsd: 0.003, totalTokens: 0, error: 'execution cancelled' } },
      totalCost: 0.003, totalLatencyMs: 1, totalTokens: 0, error: 'execution cancelled',
    };
  };
  const startQueue = (workerOptions: { leaseMs?: number; maxExecutionMs?: number } = {}): void => {
    runQueue = startManifestRunQueue(db, (queue, replays) => new ExecutionService(
      new ManifestRepo(db), { findActiveByManifestHashInOrg: () => [] }, new TraceRepo(db), new ExecutionRepo(db), { execute }, selectByCanary, queue,
      undefined, undefined, undefined, replays,
    ), workerOptions);
  };

  beforeEach(() => {
    db = buildTestDb();
    seedOrg(db, ORG);
    db.prepare("INSERT INTO workspaces (id, org_id, name, organization, created_at, updated_at) VALUES ('ws1', ?, 'WS', '', ?, ?)").run(ORG, AT, AT);
    db.prepare("INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES ('proj1', 'ws1', 'P', '', ?, ?)").run(AT, AT);
    db.prepare("INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES ('cap1', 'proj1', 'C', '', ?, ?)").run(AT, AT);
    manifestHash = storeManifest(new ManifestRepo(db), buildLeafManifest({ id: 'spend-m', metadata: { capabilityId: 'cap1' } }), ORG);
    running = new Promise<void>((resolve) => { started = resolve; });
  });
  afterEach(async () => {
    await runQueue.stop();
    db.close();
  });

  it('charges a run its caller cancelled what it really spent, after the call in flight settled', async () => {
    startQueue();
    const runner = durableStewardRunner(runQueue.service, 'dev', { spend: runQueue.jobs, pollMs: 5 });
    const controller = new AbortController();
    const executionId = randomUUID();
    const trace = runner.execute(manifestHash, { executionId, inputs: {}, organizationId: ORG, maxCostUsd: 0.05, signal: controller.signal });
    await running;
    controller.abort();
    expect(await trace).toMatchObject({ status: 'cancelled', totalCost: expect.closeTo(0.003, 12) });
    expect(runQueue.jobs.get(ORG, executionId).state).toBe('cancelled');
  });

  it('charges a run its time limit stopped what it really spent', async () => {
    startQueue({ leaseMs: 200, maxExecutionMs: 200 });
    const runner = durableStewardRunner(runQueue.service, 'dev', { spend: runQueue.jobs, pollMs: 5 });
    const executionId = randomUUID();
    const trace = await runner.execute(manifestHash, { executionId, inputs: {}, organizationId: ORG, maxCostUsd: 0.05 });
    expect(trace).toMatchObject({ status: 'failed', totalCost: expect.closeTo(0.003, 12) });
    expect(runQueue.jobs.get(ORG, executionId).state).toBe('timed-out');
  });
});
