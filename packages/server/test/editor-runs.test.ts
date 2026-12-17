import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import type { ExecuteOptions, ExecutionTrace } from '../src/agents/executor/index.js';
import { selectByCanary } from '../src/application/canary-routing.js';
import { ExecutionService } from '../src/application/execution-service.js';
import type { ManifestRunView } from '../src/application/manifest-run-service.js';
import type { OrgContext } from '../src/middleware/org-context.js';
import { ExecutionRepo } from '../src/repos/execution.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { RunEventRepo } from '../src/repos/run-event.js';
import { TraceRepo } from '../src/repos/trace.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { registerExecutionRoutes } from '../src/routes/execution.js';
import { buildTestDb } from './helpers/db.js';
import { buildLeafManifest, storeManifest } from './helpers/manifest.js';
import { startManifestRunQueue, type ManifestRunQueueHarness } from './helpers/manifest-run-queue.js';
import { testOrgContext } from './helpers/org-context.js';

const ORG = 'org-editor';
const OTHER_ORG = 'org-other';

function seed(db: Database.Database): void {
  for (const id of [ORG, OTHER_ORG]) {
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z')").run(id, id, id);
  }
  db.prepare("INSERT INTO workspaces (id, org_id, name, organization, created_at, updated_at) VALUES ('ws1', ?, 'WS', '', '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z')").run(ORG);
  db.prepare("INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES ('proj1', 'ws1', 'P', '', '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z')").run();
  db.prepare("INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES ('cap1', 'proj1', 'C', '', '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z')").run();
}

/** Resolves once `signal` aborts, as a run held mid-way that a cancel or shutdown stops. */
const untilAborted = (signal: AbortSignal | undefined): Promise<void> => new Promise((resolve) => {
  if (!signal || signal.aborted) return resolve();
  signal.addEventListener('abort', () => resolve(), { once: true });
});

describe('editor runs: durable manifest runs the editor follows after its request', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let runQueue: ManifestRunQueueHarness<ExecutionService>;
  let caller: OrgContext;
  let manifestHash: string;
  let release: () => void;
  const signals: AbortSignal[] = [];

  beforeEach(async () => {
    db = buildTestDb();
    seed(db);
    signals.length = 0;
    const manifestRepo = new ManifestRepo(db);
    const executionRepo = new ExecutionRepo(db);
    const events = new RunEventRepo(db);
    manifestHash = storeManifest(manifestRepo, buildLeafManifest({ id: 'editor-m', metadata: { capabilityId: 'cap1' } }), ORG);
    let released = new Promise<void>((resolve) => { release = resolve; });
    // The run reports its node as it starts, as the executor journals it, then waits to be released or stopped.
    const execute = async (hash: string, _manifest: unknown, options: ExecuteOptions): Promise<ExecutionTrace> => {
      if (options.signal) signals.push(options.signal);
      const now = new Date().toISOString();
      events.append(ORG, options.executionId, { type: 'status', executionId: options.executionId, data: { kind: 'node_start', nodeId: 'root' }, timestamp: now });
      await Promise.race([released, untilAborted(options.signal)]);
      const cancelled = options.signal?.aborted ?? false;
      if (!cancelled) events.append(ORG, options.executionId, { type: 'status', executionId: options.executionId, data: { kind: 'node_complete', nodeId: 'root' }, timestamp: now });
      released = new Promise<void>((resolve) => { release = resolve; });
      return {
        executionId: options.executionId, manifestHash: hash, status: cancelled ? 'cancelled' : 'completed', startedAt: now, endedAt: now,
        nodeResults: { root: { nodeId: 'root', status: cancelled ? 'cancelled' : 'completed', output: 'done', latencyMs: 1, costUsd: 0, totalTokens: 0, error: '' } },
        totalCost: 0, totalLatencyMs: 1, totalTokens: 0,
      };
    };
    runQueue = startManifestRunQueue(db, (queue, replays) => new ExecutionService(
      manifestRepo, { findActiveByManifestHashInOrg: () => [] }, new TraceRepo(db), executionRepo, { execute }, selectByCanary, queue,
      undefined, undefined, undefined, replays,
    ));
    caller = testOrgContext(ORG, 'editor', 'starter');
    app = Fastify({ logger: false });
    app.addHook('preHandler', (request, _reply, done) => {
      request.orgContext = caller;
      done();
    });
    registerErrorHandler(app);
    await app.register(async (instance) => {
      await registerExecutionRoutes(instance, { executionRepo, executionService: runQueue.service, replayService: runQueue.replays, manifestRuns: runQueue.manifestRuns });
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    await runQueue.stop();
    db.close();
  });

  const startPreview = async (): Promise<ManifestRunView> => {
    const started = await app.inject({ method: 'POST', url: '/api/executions', payload: { manifestHash, inputs: { input: 'hi' }, preview: true }, headers: { prefer: 'respond-async' } });
    expect(started.statusCode).toBe(202);
    return started.json<ManifestRunView>();
  };
  const run = async (id: string): Promise<ManifestRunView> => (await app.inject({ method: 'GET', url: `/api/executions/${id}/run` })).json<ManifestRunView>();
  const waitFor = async (id: string, done: (view: ManifestRunView) => boolean): Promise<ManifestRunView> => {
    for (let poll = 0; poll < 400; poll += 1) {
      const view = await run(id);
      if (done(view)) return view;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`run ${id} never reached the expected state`);
  };

  it('answers 202 under Prefer: respond-async, shows the nodes reached, and ends with the trace', async () => {
    const started = await startPreview();
    expect(started).toMatchObject({ manifestHash, preview: true, replayOf: null, startedBy: 'starter', result: null });

    const running = await waitFor(started.executionId, (view) => view.progress.nodes.length > 0);
    expect(running).toMatchObject({ state: 'running', progress: { nodes: [{ nodeId: 'root', status: 'running' }] } });

    release();
    const ended = await waitFor(started.executionId, (view) => view.state === 'completed');
    expect(ended.progress.nodes).toEqual([{ nodeId: 'root', status: 'completed' }]);
    expect(ended.result).toMatchObject({ executionId: started.executionId, status: 'completed', pickedReleaseId: null, preview: true });
  });

  it('names the trace a run recorded once it ended, so the editor can open the run itself', async () => {
    const started = await startPreview();
    expect(started.traceRunId).toBeNull();
    const running = await waitFor(started.executionId, (view) => view.state === 'running');
    // A going run is followed by polling; its trace is named only once the run ended.
    expect(running.traceRunId).toBeNull();

    release();
    const ended = await waitFor(started.executionId, (view) => view.state === 'completed');
    const trace = new TraceRepo(db).findByIdInOrg(ended.traceRunId ?? '', ORG);
    expect(trace?.attributes).toMatchObject({ executionJobId: started.executionId });
    // Another organization's runs never name it.
    expect(new TraceRepo(db).findLatestOfJobInOrg(started.executionId, OTHER_ORG, started.createdAt)).toBeNull();
  });

  it('gives a reopened editor the newest run its person started of the manifest, and no one else\'s', async () => {
    expect((await app.inject({ method: 'GET', url: `/api/executions/latest-run?manifestHash=${manifestHash}` })).json()).toEqual({ run: null });
    const started = await startPreview();

    const latest = await app.inject({ method: 'GET', url: `/api/executions/latest-run?manifestHash=${manifestHash}` });
    expect(latest.json<{ run: ManifestRunView }>().run.executionId).toBe(started.executionId);
    caller = testOrgContext(ORG, 'editor', 'someone-else');
    expect((await app.inject({ method: 'GET', url: `/api/executions/latest-run?manifestHash=${manifestHash}` })).json()).toEqual({ run: null });
    caller = testOrgContext(OTHER_ORG, 'admin', 'starter');
    expect((await app.inject({ method: 'GET', url: `/api/executions/${started.executionId}/run` })).statusCode).toBe(404);
    caller = testOrgContext(ORG, 'editor', 'starter');
    release();
  });

  it('lets the person who started a run, or an admin, cancel it, and no one else', async () => {
    const first = await startPreview();
    await waitFor(first.executionId, (view) => view.state === 'running');
    caller = testOrgContext(ORG, 'editor', 'someone-else');
    const forbidden = await app.inject({ method: 'POST', url: `/api/executions/${first.executionId}/cancel` });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json()).toMatchObject({ error: { code: 'RUN_CANCEL_FORBIDDEN' } });

    caller = testOrgContext(ORG, 'editor', 'starter');
    expect((await app.inject({ method: 'POST', url: `/api/executions/${first.executionId}/cancel` })).json()).toMatchObject({ state: 'cancelled' });
    await expect.poll(() => signals[0]?.aborted).toBe(true);

    const second = await startPreview();
    await waitFor(second.executionId, (view) => view.state === 'running');
    caller = testOrgContext(ORG, 'admin', 'an-admin');
    expect((await app.inject({ method: 'POST', url: `/api/executions/${second.executionId}/cancel` })).json()).toMatchObject({ state: 'cancelled' });
    await expect.poll(() => signals[1]?.aborted).toBe(true);
  });

  it('runs a run a shutdown interrupted again on the next worker', async () => {
    const started = await startPreview();
    await waitFor(started.executionId, (view) => view.state === 'running');
    await runQueue.worker.stop();
    expect((await run(started.executionId)).state).toBe('queued');

    const next = runQueue.durable.createWorker({ pollMs: 5, manifestRuns: { run: (job, context) => runQueue.service.runAttempt(job, context) } });
    next.start();
    try {
      await waitFor(started.executionId, (view) => view.state === 'running');
      release();
      expect((await waitFor(started.executionId, (view) => view.state === 'completed')).result).toMatchObject({ status: 'completed' });
    } finally {
      await next.stop();
    }
  });
});
