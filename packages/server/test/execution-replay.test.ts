import { storeManifest } from './helpers/manifest.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, type Execution, type Manifest } from '@promptsheon/shared';
import { ExecutionRepo, ReplayInputsUnavailableError } from '../src/repos/execution.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { TraceRepo } from '../src/repos/trace.js';
import { registerExecutionRoutes } from '../src/routes/execution.js';
import { ExecutionService } from '../src/application/execution-service.js';
import { selectByCanary } from '../src/application/canary-routing.js';
import type { ExecuteOptions, ExecutionTrace } from '../src/agents/executor/index.js';
import type { ReplayRunView } from '../src/application/execution-replay-service.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import type { OrgContext } from '../src/middleware/org-context.js';
import { testOrgContext } from './helpers/org-context.js';
import { startManifestRunQueue, type ManifestRunQueueHarness } from './helpers/manifest-run-queue.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, '..', '..', 'shared', 'db', 'migrations');

function loadAllMigrations() {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.up.sql'))
    .map((f) => {
      const version = parseInt(f.split('_')[0], 10);
      const up = readFileSync(join(MIGRATIONS_DIR, f), 'utf-8');
      return { version, name: f, up };
    })
    .filter((m) => m.version !== 0)
    .sort((a, b) => a.version - b.version);
}

function buildLeafManifest(id = 'm1'): Manifest {
  return {
    id,
    version: 1,
    prompt: { systemPrompt: 'x', userTemplate: '{{input}}' },
    model: { provider: 'openai', modelId: 'gpt-4', temperature: 0.7, maxTokens: 100 },
    runtime: {
      timeoutMs: 1000,
      nodeTimeoutMs: 1000,
      totalTimeoutMs: 5000,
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
    metadata: { capabilityId: 'cap1' },
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };
}

function insertTestData(db: ReturnType<typeof Database>): void {
  db.prepare("INSERT OR IGNORE INTO orgs (id, name, slug, created_at, updated_at) VALUES ('unscoped', 'unscoped', 'unscoped', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')").run();
  db.prepare(
    `INSERT INTO workspaces (id, org_id, name, organization, created_at, updated_at)
     VALUES ('ws1', 'unscoped', 'Test WS', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
  ).run();
  db.prepare(
    `INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at)
     VALUES ('proj1', 'ws1', 'Test Project', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
  ).run();
  db.prepare(
    `INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at)
     VALUES ('cap1', 'proj1', 'Test', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
  ).run();
  db.prepare(
    `INSERT INTO capability_versions (id, capability_id, version, manifest, manifest_hash, created_at, created_by)
     VALUES ('cv1', 'cap1', 1, '{}', 'placeholder', '2026-01-01T00:00:00Z', 'tester')`,
  ).run();
}

/** What a replay's run does: the stubbed executor runs this. */
type RunScript = (manifestHash: string, manifest: Manifest, options: ExecuteOptions & { traceRunId?: string }) => Promise<ExecutionTrace>;

interface TestHarness {
  db: ReturnType<typeof Database>;
  app: FastifyInstance;
  executionRepo: ExecutionRepo;
  manifestRepo: ManifestRepo;
  traceRepo: TraceRepo;
  runQueue: ManifestRunQueueHarness<ExecutionService>;
  /** What the next replay runs; replace it per test. */
  run: { script: RunScript };
  /** The member every request comes from; replace it to act as someone else. */
  caller: { context: OrgContext };
}

async function setupHarness(): Promise<TestHarness> {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applyMigrations(db, loadAllMigrations());
  insertTestData(db);
  const manifestRepo = new ManifestRepo(db);
  const executionRepo = new ExecutionRepo(db);
  const traceRepo = new TraceRepo(db);
  const run: TestHarness['run'] = { script: async () => { throw new Error('no run scripted'); } };
  const caller: TestHarness['caller'] = { context: testOrgContext('unscoped', 'editor', 'starter') };
  // Replays are durable manifest runs, as the server composes them: the run's lineage is recorded by the replay service.
  const runQueue = startManifestRunQueue(db, (queue, replays) => new ExecutionService(
    manifestRepo,
    { findActiveByManifestHashInOrg: () => [] },
    traceRepo,
    executionRepo,
    { execute: (hash, manifest, options) => run.script(hash, manifest, options) },
    selectByCanary,
    queue,
    undefined,
    undefined,
    undefined,
    replays,
  ));
  const app = Fastify();
  app.addHook('preHandler', (request, _reply, done) => {
    request.orgContext = caller.context;
    done();
  });
  registerErrorHandler(app);
  await app.register(async (instance) => {
    await registerExecutionRoutes(instance, {
      executionRepo,
      executionService: runQueue.service,
      replayService: runQueue.replays,
      manifestRuns: runQueue.manifestRuns,
    });
  });
  await app.ready();
  return { db, app, executionRepo, manifestRepo, traceRepo, runQueue, run, caller };
}

/** Resolves once `released` resolves or `signal` aborts, as a run held mid-way that a cancel or shutdown stops. */
const holdUntil = (released: Promise<void>, signal: AbortSignal | undefined): Promise<void> => new Promise((resolve) => {
  void released.then(resolve);
  if (signal?.aborted) resolve();
  signal?.addEventListener('abort', () => resolve(), { once: true });
});

describe('ExecutionReplayService / POST /api/executions/:id/replay', () => {
  let h: TestHarness;

  beforeEach(async () => {
    h = await setupHarness();
  });
  afterEach(async () => {
    await h.app.close();
    await h.runQueue.stop();
    h.db.close();
  });

  /** An execution of cv1 whose manifest is stored, ready to replay. */
  const replayableExecution = (manifestId: string): { original: Execution; manifestHash: string } => {
    const original = h.executionRepo.create({
      capabilityVersionId: 'cv1',
      inputs: JSON.stringify({ q: 'hello' }),
      inputHash: 'h1',
      outputs: JSON.stringify({ node1: 'first' }),
      model: 'gpt-4',
      provider: 'openai',
      latencyMs: 100,
      costUsd: 0.001,
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      error: '',
      traceId: 'trace-1',
      environment: 'prod',
    });
    const manifestHash = storeManifest(h.manifestRepo, buildLeafManifest(manifestId), 'unscoped', { goal: 'g' });
    h.db.prepare(`UPDATE capability_versions SET manifest_hash = ? WHERE id = 'cv1'`).run(manifestHash);
    return { original, manifestHash };
  };

  /** A completed trace whose one node answered `output`. */
  const traceOf = (manifestHash: string, executionId: string, output: string): ExecutionTrace => ({
    executionId,
    manifestHash,
    status: 'completed',
    startedAt: '2026-01-01T00:00:00Z',
    endedAt: '2026-01-01T00:00:01Z',
    nodeResults: { node1: { nodeId: 'node1', status: 'completed', output, latencyMs: 50, costUsd: 0.001, totalTokens: 12, error: '' } },
    totalCost: 0.001,
    totalLatencyMs: 50,
    totalTokens: 12,
  });

  /** Read the newest replay of `originalId` until `done` holds of it. */
  const waitForReplay = async (originalId: string, done: (replay: ReplayRunView) => boolean): Promise<ReplayRunView> => {
    for (let poll = 0; poll < 400; poll += 1) {
      const response = await h.app.inject({ method: 'GET', url: `/api/executions/${originalId}/replays/latest` });
      const { replay } = response.json<{ replay: ReplayRunView | null }>();
      if (replay && done(replay)) return replay;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('the replay never reached the expected state');
  };

  it('finds replay context for a fresh execution and parses inputs', () => {
    const original = h.executionRepo.create({
      capabilityVersionId: 'cv1',
      inputs: JSON.stringify({ foo: 'bar', n: 42 }),
      inputHash: 'abc123',
      outputs: JSON.stringify({ node1: 'original output' }),
      model: 'gpt-4',
      provider: 'openai',
      latencyMs: 100,
      costUsd: 0.001,
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      error: '',
      traceId: 'trace-1',
      environment: 'prod',
    });
    const ctx = h.executionRepo.findReplayContextInOrg(original.id, 'unscoped');
    expect(ctx).not.toBeNull();
    expect(ctx!.manifestHash).toBe('placeholder');
    expect(ctx!.parsedInputs).toEqual({ foo: 'bar', n: 42 });
    expect(ctx!.execution.id).toBe(original.id);
  });

  it('does not resolve replay context outside the owning organization', () => {
    const original = h.executionRepo.create({
      capabilityVersionId: 'cv1',
      inputs: JSON.stringify({ foo: 'bar' }),
      outputs: '{}',
      model: 'gpt-4',
      provider: 'openai',
      latencyMs: 0,
      costUsd: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      error: '',
      traceId: 'trace-tenant',
      environment: 'prod',
    });

    expect(h.executionRepo.findReplayContextInOrg(original.id, 'other-org')).toBeNull();
  });

  it('throws ReplayInputsUnavailableError for legacy hash-stored inputs', () => {
    const id = 'legacy-row';
    h.db
      .prepare(
        `INSERT INTO executions (id, capability_version_id, inputs, outputs, model, provider, latency_ms, cost_usd, prompt_tokens, completion_tokens, total_tokens, error, trace_id, environment, timestamp)
         VALUES (?, 'cv1', ?, '{}', '', '', 0, 0, 0, 0, 0, '', '', '', '2026-01-01T00:00:00Z')`,
      )
      .run(id, 'not-json-pre-migr');
    expect(() => h.executionRepo.findReplayContextInOrg(id, 'unscoped')).toThrow(ReplayInputsUnavailableError);
  });

  it('incrementReplayCount is idempotent and updates the count', () => {
    const original = h.executionRepo.create({
      capabilityVersionId: 'cv1',
      inputs: JSON.stringify({}),
      outputs: '{}',
      model: '',
      provider: '',
      latencyMs: 0,
      costUsd: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      error: '',
      traceId: '',
      environment: '',
    });
    expect(h.executionRepo.incrementReplayCount(original.id)).toBe(1);
    expect(h.executionRepo.incrementReplayCount(original.id)).toBe(2);
    expect(h.executionRepo.incrementReplayCount(original.id)).toBe(3);
    const row = h.executionRepo.findByIdInOrg(original.id, 'unscoped');
    expect(row?.replayCount).toBe(3);
  });

  it('recordReplay persists and findReplaysByOriginal returns them all', () => {
    const original = h.executionRepo.create({
      capabilityVersionId: 'cv1',
      inputs: '{}',
      outputs: '{}',
      model: '',
      provider: '',
      latencyMs: 0,
      costUsd: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      error: '',
      traceId: '',
      environment: '',
    });
    const first = h.executionRepo.recordReplay({
      originalExecutionId: original.id,
      replayExecutionId: null,
      outcome: 'failed',
      inputsMatch: true,
      manifestMatch: false,
      modelMatch: true,
      environmentMatch: true,
      diffSummary: JSON.stringify({ reason: 'manifest_missing' }),
    });
    const replayExecutionId = h.executionRepo.create({
      capabilityVersionId: 'cv1',
      inputs: JSON.stringify({}),
      outputs: '{}',
      model: '',
      provider: '',
      latencyMs: 0,
      costUsd: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      error: '',
      traceId: '',
      environment: '',
      replayOf: original.id,
    }).id;
    const second = h.executionRepo.recordReplay({
      originalExecutionId: original.id,
      replayExecutionId,
      outcome: 'completed',
      inputsMatch: true,
      manifestMatch: true,
      modelMatch: true,
      environmentMatch: true,
      diffSummary: null,
    });
    const replays = h.executionRepo.findReplaysByOriginal(original.id);
    expect(replays).toHaveLength(2);
    const ids = replays.map((r) => r.id).sort();
    expect(ids).toEqual([first.id, second.id].sort());
    const byId = new Map(replays.map((r) => [r.id, r]));
    expect(byId.get(first.id)!.outcome).toBe('failed');
    expect(byId.get(second.id)!.outcome).toBe('completed');
    expect(byId.get(second.id)!.manifestMatch).toBe(true);
    expect(byId.get(first.id)!.manifestMatch).toBe(false);
  });

  it('POST /api/executions/:id/replay returns 404 for unknown execution', async () => {
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/executions/unknown-id/replay',
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({
      error: { code: 'EXECUTION_NOT_FOUND' },
    });
  });

  it('POST /api/executions/:id/replay returns 409 for legacy hash-stored inputs', async () => {
    const id = 'legacy';
    h.db
      .prepare(
        `INSERT INTO executions (id, capability_version_id, inputs, outputs, model, provider, latency_ms, cost_usd, prompt_tokens, completion_tokens, total_tokens, error, trace_id, environment, timestamp)
         VALUES (?, 'cv1', 'deadbeef', '{}', '', '', 0, 0, 0, 0, 0, '', '', '', '2026-01-01T00:00:00Z')`,
      )
      .run(id);
    const response = await h.app.inject({
      method: 'POST',
      url: `/api/executions/${id}/replay`,
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      error: { code: 'REPLAY_INPUTS_UNAVAILABLE' },
    });
  });

  it('GET /api/executions/:id/replays returns 404 for unknown execution', async () => {
    const response = await h.app.inject({
      method: 'GET',
      url: '/api/executions/unknown/replays',
    });
    expect(response.statusCode).toBe(404);
  });

  it('GET /api/executions/:id/replays returns [] for an execution with no replays', async () => {
    const original = h.executionRepo.create({
      capabilityVersionId: 'cv1',
      inputs: JSON.stringify({ a: 1 }),
      outputs: '{}',
      model: '',
      provider: '',
      latencyMs: 0,
      costUsd: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      error: '',
      traceId: '',
      environment: '',
    });
    const response = await h.app.inject({
      method: 'GET',
      url: `/api/executions/${original.id}/replays`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ items: [] });
  });

  it('round-trip: a replay runs as a durable run of the original\'s manifest and links via replay_of', async () => {
    const { original, manifestHash } = replayableExecution('m-replay');
    const runs: ExecuteOptions[] = [];
    h.run.script = async (_hash, _manifest, options) => {
      runs.push(options);
      return traceOf(manifestHash, options.executionId, 'replayed output');
    };

    const response = await h.app.inject({ method: 'POST', url: `/api/executions/${original.id}/replay` });
    if (response.statusCode !== 201) throw new Error(`replay returned ${response.statusCode}: ${response.body}`);
    const body = response.json() as {
      replayExecutionId: string;
      replayOf: string;
      outcome: string;
      original: Execution;
      replayed: Execution;
      diff: { addedNodes: string[]; removedNodes: string[]; changedNodes: unknown[] };
      executionJobId: string;
    };
    expect(body.replayOf).toBe(original.id);
    expect(body.replayed.replayOf).toBe(original.id);
    expect(body.replayed.environment).toBe('prod');
    expect(body.replayed.model).toBe('gpt-4');
    expect(body.outcome).toBe('diverged');
    expect(body.diff).toMatchObject({ addedNodes: [], removedNodes: [], changedNodes: [{ nodeId: 'node1', originalOutput: 'first', replayOutput: 'replayed output' }] });
    // The run is the organization's: its model spend is booked to it, on the original's inputs and environment.
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ executionId: body.executionJobId, organizationId: 'unscoped', inputs: { q: 'hello' }, environment: 'prod' });

    expect(h.executionRepo.findByIdInOrg(original.id, 'unscoped')?.replayCount).toBe(1);
    const replays = h.executionRepo.findReplaysByOriginal(original.id);
    expect(replays).toHaveLength(1);
    expect(replays[0]).toMatchObject({ outcome: 'diverged', manifestMatch: true, environmentMatch: true, inputsMatch: true, modelMatch: true, replayExecutionId: body.replayExecutionId });
  });

  it('records a replay whose node outputs match the original as completed', async () => {
    const { original, manifestHash } = replayableExecution('m-replay-same');
    h.run.script = async (_hash, _manifest, options) => traceOf(manifestHash, options.executionId, 'first');

    const response = await h.app.inject({ method: 'POST', url: `/api/executions/${original.id}/replay` });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ outcome: 'completed', diff: { changedNodes: [], addedNodes: [], removedNodes: [] } });
  });

  it('persists failed replay evidence when the executor throws', async () => {
    const { original } = replayableExecution('m-replay-failure');
    h.run.script = async () => {
      throw new Error('provider unavailable');
    };

    const response = await h.app.inject({ method: 'POST', url: `/api/executions/${original.id}/replay` });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({ error: { code: 'REPLAY_FAILED', message: 'provider unavailable' } });

    const replays = h.executionRepo.findReplaysByOriginal(original.id);
    expect(replays).toHaveLength(1);
    expect(replays[0]!.outcome).toBe('failed');
    expect(replays[0]!.replayExecutionId).not.toBeNull();
    expect(JSON.parse(replays[0]!.diffSummary ?? '{}')).toMatchObject({ reason: 'executor_failed', error: 'provider unavailable' });

    const replayed = h.executionRepo.findByIdInOrg(replays[0]!.replayExecutionId!, 'unscoped');
    expect(replayed?.error).toBe('provider unavailable');
    expect(replayed?.outputs).toBe('{}');
    expect(replayed?.replayOf).toBe(original.id);
    expect(replayed?.replayCount).toBe(0);
    expect(h.executionRepo.findByIdInOrg(original.id, 'unscoped')?.replayCount).toBe(0);

    const traceRunId = (h.db.prepare('SELECT id FROM trace_runs WHERE execution_id = ?').get(replayed!.id) as { id: string }).id;
    const traceRun = h.traceRepo.findById(traceRunId);
    expect(traceRun?.status).toBe('error');
    expect(traceRun?.endTime).not.toBeNull();
  });

  it('answers 202 under Prefer: respond-async, shows the run\'s progress, and is found again after the request', async () => {
    const { original, manifestHash } = replayableExecution('m-replay-async');
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    h.run.script = async (_hash, _manifest, options) => {
      await holdUntil(released, options.signal);
      return traceOf(manifestHash, options.executionId, 'later output');
    };

    const started = await h.app.inject({ method: 'POST', url: `/api/executions/${original.id}/replay`, headers: { prefer: 'respond-async' } });
    expect(started.statusCode).toBe(202);
    expect(started.headers['location']).toBe(`/api/executions/${original.id}/replays/latest`);
    const view = started.json<ReplayRunView>();
    expect(view).toMatchObject({ originalExecutionId: original.id, result: null, run: { replayOf: original.id, startedBy: 'starter', manifestHash } });

    const running = await waitForReplay(original.id, (replay) => replay.run.state === 'running');
    expect(running.run.executionId).toBe(view.run.executionId);
    // One unfinished replay of an execution at a time.
    const second = await h.app.inject({ method: 'POST', url: `/api/executions/${original.id}/replay`, headers: { prefer: 'respond-async' } });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ error: { code: 'REPLAY_BUSY' } });

    release();
    const ended = await waitForReplay(original.id, (replay) => replay.result !== null);
    expect(ended.run.state).toBe('completed');
    expect(ended.result).toMatchObject({ outcome: 'diverged', replayed: { replayOf: original.id } });
  });

  it('lets the person who started a replay, or an admin, cancel it, and no one else', async () => {
    const { original, manifestHash } = replayableExecution('m-replay-cancel');
    const seen: AbortSignal[] = [];
    h.run.script = async (_hash, _manifest, options) => {
      if (options.signal) seen.push(options.signal);
      await holdUntil(new Promise<void>(() => undefined), options.signal);
      return { ...traceOf(manifestHash, options.executionId, ''), status: 'cancelled' };
    };
    const start = async (): Promise<string> => {
      const started = await h.app.inject({ method: 'POST', url: `/api/executions/${original.id}/replay`, headers: { prefer: 'respond-async' } });
      expect(started.statusCode).toBe(202);
      const jobId = started.json<ReplayRunView>().run.executionId;
      await waitForReplay(original.id, (replay) => replay.run.state === 'running');
      return jobId;
    };

    const first = await start();
    h.caller.context = testOrgContext('unscoped', 'editor', 'someone-else');
    const forbidden = await h.app.inject({ method: 'POST', url: `/api/executions/${first}/cancel` });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json()).toMatchObject({ error: { code: 'RUN_CANCEL_FORBIDDEN' } });

    h.caller.context = testOrgContext('unscoped', 'editor', 'starter');
    const byStarter = await h.app.inject({ method: 'POST', url: `/api/executions/${first}/cancel` });
    expect(byStarter.statusCode).toBe(200);
    expect(byStarter.json()).toMatchObject({ state: 'cancelled', replayOf: original.id });
    await waitForReplay(original.id, (replay) => replay.run.executionId === first && replay.run.state === 'cancelled');
    await expect.poll(() => seen[0]?.aborted).toBe(true);

    const second = await start();
    h.caller.context = testOrgContext('unscoped', 'admin', 'an-admin');
    const byAdmin = await h.app.inject({ method: 'POST', url: `/api/executions/${second}/cancel` });
    expect(byAdmin.json()).toMatchObject({ state: 'cancelled' });
    // Another organization's member reads the run as missing.
    h.caller.context = testOrgContext('other-org', 'admin', 'outsider');
    expect((await h.app.inject({ method: 'GET', url: `/api/executions/${second}/run` })).statusCode).toBe(404);
  });

  it('resumes a replay a shutdown interrupted on the next worker, recording one replay', async () => {
    const { original, manifestHash } = replayableExecution('m-replay-requeue');
    let attempts = 0;
    h.run.script = async (_hash, _manifest, options) => {
      attempts += 1;
      if (attempts === 1) {
        await holdUntil(new Promise<void>(() => undefined), options.signal);
        // A shutdown hands the run back; the executor reports what it did before it stopped.
        throw new Error('interrupted by shutdown');
      }
      return traceOf(manifestHash, options.executionId, 'after restart');
    };
    const started = await h.app.inject({ method: 'POST', url: `/api/executions/${original.id}/replay`, headers: { prefer: 'respond-async' } });
    const jobId = started.json<ReplayRunView>().run.executionId;
    await waitForReplay(original.id, (replay) => replay.run.state === 'running');

    await h.runQueue.worker.stop();
    expect(h.runQueue.jobs.get('unscoped', jobId).state).toBe('queued');
    const next = h.runQueue.durable.createWorker({ pollMs: 5, manifestRuns: { run: (job, context) => h.runQueue.service.runAttempt(job, context) } });
    next.start();
    try {
      const ended = await waitForReplay(original.id, (replay) => replay.result !== null);
      expect(ended.run.executionId).toBe(jobId);
      expect(ended.result).toMatchObject({ outcome: 'diverged', replayed: { outputs: expect.stringContaining('after restart') } });
      expect(attempts).toBe(2);
      expect(h.executionRepo.findByIdInOrg(original.id, 'unscoped')?.replayCount).toBe(1);
    } finally {
      await next.stop();
    }
  });
});
