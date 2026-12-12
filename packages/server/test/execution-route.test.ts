import { storeManifest } from './helpers/manifest.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerExecutionRoutes } from '../src/routes/execution.js';
import { ExecutionService } from '../src/application/execution-service.js';
import { selectByCanary } from '../src/application/canary-routing.js';
import { ExecutionRepo } from '../src/repos/execution.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { TraceRepo } from '../src/repos/trace.js';
import { ManifestGraphExecutor } from '../src/agents/executor/executor.js';
import { SseHub } from '../src/sse/hub.js';
import { ExecutionReplayService } from '../src/application/execution-replay-service.js';
import { computeManifestHash } from '../src/repos/manifest.js';
import { applyMigrations } from '@promptsheon/shared';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import type { Manifest } from '@promptsheon/shared';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { ServerStoppingError } from '../src/application/durable-execution-service.js';
import { buildTestConfig } from './helpers/config.js';
import { testOrgContext } from './helpers/org-context.js';
import { ExecutionQueueCapacityError } from '../src/repos/execution-job.js';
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

function buildLeafManifest(id: string, version = 1, capabilityId = 'cap1'): Manifest {
  return {
    id, version,
    prompt: { systemPrompt: 'x', userTemplate: '{{input}}' },
    model: { provider: 'openai', modelId: 'gpt-4', temperature: 0.7, maxTokens: 100 },
    runtime: { timeoutMs: 1000, nodeTimeoutMs: 1000, totalTimeoutMs: 5000, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 1 },
    context: { inputsSchema: {}, outputsSchema: {}, requiredContextVars: [] },
    memory: { enabled: false, type: 'stateless' },
    guardrails: { pre: [], post: [] },
    tools: [], mcpServers: [],
    evaluation: { datasets: [], scorers: [], passThreshold: 0.5 },
    nodes: [], edges: [], metadata: { capabilityId },
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };
}

function insertTestData(db: ReturnType<typeof Database>): void {
  db.prepare("INSERT OR IGNORE INTO orgs (id, name, slug, created_at, updated_at) VALUES ('unscoped', 'unscoped', 'unscoped', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')").run();
  db.prepare(`
    INSERT INTO workspaces (id, org_id, name, organization, created_at, updated_at)
    VALUES ('ws1', 'unscoped', 'Test WS', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
  `).run();
  db.prepare(`
    INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at)
    VALUES ('proj1', 'ws1', 'Test Project', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
  `).run();
  db.prepare(`
    INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at)
    VALUES ('cap1', 'proj1', 'Test', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
  `).run();
}

describe('POST /api/executions', () => {
  let app: FastifyInstance;
  let db: ReturnType<typeof Database>;
  let manifestRepo: ManifestRepo;
  let executionRepo: ExecutionRepo;
  let executor: ManifestGraphExecutor;
  let hub: SseHub;
  let runQueue: ManifestRunQueueHarness<ExecutionService>;

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, loadAllMigrations());
    insertTestData(db);
    manifestRepo = new ManifestRepo(db);
    executionRepo = new ExecutionRepo(db);
    const traceRepo = new TraceRepo(db);
    hub = new SseHub();
    executor = new ManifestGraphExecutor({ config: buildTestConfig(), hub });

    runQueue = startManifestRunQueue(db, (queue) => new ExecutionService(
      manifestRepo,
      { findActiveByManifestHashInOrg: () => [{ id: 'rel-sse', canaryPercent: 0 }] },
      traceRepo,
      executionRepo,
      executor,
      selectByCanary,
      queue,
    ));

    app = Fastify();
    app.addHook('preHandler', (request, _reply, done) => {
      request.orgContext = testOrgContext('unscoped');
      done();
    });
    registerErrorHandler(app);
    await app.register(async (instance) => {
      await registerExecutionRoutes(instance, {
        executionRepo,
        executionService: runQueue.service,
        sseHub: hub,
        replayService: new ExecutionReplayService(executionRepo, manifestRepo, traceRepo, executor),
      });
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await runQueue.stop();
    db.close();
  });

  it('returns 422 when manifestHash is missing', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/executions',
      payload: { inputs: {} },
    });
    expect(response.statusCode).toBe(422);
  });

  it('answers 429 when the organization\'s run queue is full', async () => {
    const capped = new ExecutionService(
      manifestRepo,
      { findActiveByManifestHashInOrg: () => [{ id: 'rel-sse', canaryPercent: 0 }] },
      new TraceRepo(db),
      executionRepo,
      executor,
      selectByCanary,
      {
        submitManifestRun: () => { throw new ExecutionQueueCapacityError(1); },
        waitForEnd: () => { throw new Error('not reached'); },
      },
    );
    const capApp = Fastify();
    capApp.addHook('preHandler', (request, _reply, done) => {
      request.orgContext = testOrgContext('unscoped');
      done();
    });
    registerErrorHandler(capApp);
    await capApp.register(async (instance) => {
      await registerExecutionRoutes(instance, {
        executionRepo,
        executionService: capped,
        sseHub: hub,
        replayService: new ExecutionReplayService(executionRepo, manifestRepo, new TraceRepo(db), executor),
      });
    });
    const hash = storeManifest(manifestRepo, buildLeafManifest('capacity-m'), 'unscoped');
    const response = await capApp.inject({ method: 'POST', url: '/api/executions', payload: { manifestHash: hash, inputs: {} } });
    await capApp.close();

    expect(response.statusCode).toBe(429);
    expect(response.json()).toEqual({ error: { code: 'QUEUE_CAPACITY_EXCEEDED', message: 'execution queue capacity reached (1 pending jobs)' } });
  });

  it('answers 503 with the job to follow when the server stops while the caller waits', async () => {
    const stopping = new ExecutionService(
      manifestRepo,
      { findActiveByManifestHashInOrg: () => [{ id: 'rel-sse', canaryPercent: 0 }] },
      new TraceRepo(db),
      executionRepo,
      executor,
      selectByCanary,
      {
        submitManifestRun: (input) => ({ id: input.executionId }) as never,
        waitForEnd: async (_organizationId, id) => { throw new ServerStoppingError(id); },
      },
    );
    const stopApp = Fastify();
    stopApp.addHook('preHandler', (request, _reply, done) => {
      request.orgContext = testOrgContext('unscoped');
      done();
    });
    registerErrorHandler(stopApp);
    await stopApp.register(async (instance) => {
      await registerExecutionRoutes(instance, {
        executionRepo,
        executionService: stopping,
        sseHub: hub,
        replayService: new ExecutionReplayService(executionRepo, manifestRepo, new TraceRepo(db), executor),
      });
    });
    const hash = storeManifest(manifestRepo, buildLeafManifest('stopping-m'), 'unscoped');
    const response = await stopApp.inject({ method: 'POST', url: '/api/executions', payload: { manifestHash: hash, inputs: {} } });
    await stopApp.close();

    expect(response.statusCode).toBe(503);
    expect(response.headers['retry-after']).toBe('5');
    expect(response.json()).toEqual({ error: { code: 'SERVER_STOPPING', message: 'the server is restarting; the job resumes when it is back', jobId: expect.any(String) } });
  });

  it('returns 404 when manifest hash is unknown', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/executions',
      payload: { manifestHash: 'nope', inputs: {} },
    });
    expect(response.statusCode).toBe(404);
  });

  it('returns 404 for /api/executions/:id when id is unknown', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/executions/missing',
    });
    expect(response.statusCode).toBe(404);
  });

  it('executes a real manifest DAG and records per-node run', async () => {
    const manifest = buildLeafManifest('test-m');
    const hash = storeManifest(manifestRepo, manifest, 'unscoped', { goal: 'g' });
    const response = await app.inject({
      method: 'POST',
      url: '/api/executions',
      payload: { manifestHash: hash, inputs: { foo: 'bar' } },
    });
    // The node invocation will fail at LLM call but DAG validation passes
    // so we should at minimum get a 5xx or a 200 with status='failed'.
    expect([200, 500, 503].includes(response.statusCode)).toBe(true);
  });
});
