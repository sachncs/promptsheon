import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import type { Manifest } from '@promptsheon/shared';
import { ReasoningCompiler, type CompileContext } from '../src/agents/compiler/compiler.js';
import { CompilerOutputError } from '../src/agents/compiler/errors.js';
import { compileTask, decompileTask } from '../src/application/model-tasks.js';
import type { ModelTaskView } from '../src/application/model-task-service.js';
import { SpendGate } from '../src/hardening/cost-caps.js';
import type { OrgContext } from '../src/middleware/org-context.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { registerCompilerRoutes } from '../src/routes/compiler.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { registerModelTaskRoutes } from '../src/routes/model-tasks.js';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { CLAUDE_MODEL_ID, claudeModel, startClaude } from './helpers/claude.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';
import { buildLeafManifest } from './helpers/manifest.js';
import { startModelTasks, type ModelTaskHarness } from './helpers/model-tasks.js';
import { testOrgContext } from './helpers/org-context.js';

const ORG = 'org-1';
const OTHER_ORG = 'org-2';

/** What the scripted compiler does on its next compile. */
type CompileScript = (manifest: Manifest, context: CompileContext) => Promise<Manifest>;

/** Resolves once `signal` aborts, as a model call in flight that a cancel, a shutdown or a time limit stops. */
const untilAborted = (signal: AbortSignal | undefined): Promise<void> => new Promise((resolve) => {
  if (!signal || signal.aborted) return resolve();
  signal.addEventListener('abort', () => resolve(), { once: true });
});

function seedOrgs(db: Database.Database): void {
  for (const id of [ORG, OTHER_ORG]) {
    db.prepare("INSERT OR IGNORE INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z')").run(id, id, id);
  }
}

describe('compiles as durable model tasks', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let tasks: ModelTaskHarness;
  let caller: OrgContext;
  let script: CompileScript;
  let compiles: number;

  beforeEach(async () => {
    db = buildTestDb();
    seedOrgs(db);
    compiles = 0;
    script = async (manifest) => ({ ...manifest, prompt: { ...manifest.prompt, systemPrompt: 'compiled' } });
    const compiler = {
      compile: (manifest: Manifest, context: CompileContext = {}) => {
        compiles += 1;
        return script(manifest, context);
      },
      decompile: async () => 'original prompt',
    };
    tasks = startModelTasks(db, { compile: compileTask(compiler), decompile: decompileTask(compiler) });
    caller = testOrgContext(ORG, 'editor', 'starter');
    app = Fastify({ logger: false });
    app.addHook('preHandler', (request, _reply, done) => {
      request.orgContext = caller;
      done();
    });
    registerErrorHandler(app);
    registerCompilerRoutes(app, compiler, tasks.service);
    registerModelTaskRoutes(app, tasks.service);
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    await tasks.stop();
    db.close();
  });

  const compile = (headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: '/api/compiler/compile', payload: { manifest: buildLeafManifest(), constraints: ['short'] }, headers });
  const view = async (jobId: string): Promise<ModelTaskView> => (await app.inject({ method: 'GET', url: `/api/model-tasks/${jobId}` })).json<ModelTaskView>();
  const waitFor = async (jobId: string, done: (task: ModelTaskView) => boolean): Promise<ModelTaskView> => {
    for (let poll = 0; poll < 400; poll += 1) {
      const task = await view(jobId);
      if (done(task)) return task;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`task ${jobId} never reached the expected state`);
  };
  /** Start a compile that reports one model call costing `costUsd`, then waits until it is stopped. */
  const startHeldCompile = async (costUsd = 0.002): Promise<{ jobId: string; signals: AbortSignal[] }> => {
    const signals: AbortSignal[] = [];
    script = async (manifest, context) => {
      if (context.signal) signals.push(context.signal);
      context.onSpent?.(costUsd);
      await untilAborted(context.signal);
      context.signal?.throwIfAborted();
      return manifest;
    };
    const started = await compile({ prefer: 'respond-async' });
    expect(started.statusCode).toBe(202);
    const { jobId } = started.json<ModelTaskView>();
    await waitFor(jobId, (task) => task.progress.modelCalls === 1);
    return { jobId, signals };
  };

  it('waits for the compile by default and answers with the compiled manifest, as before', async () => {
    const response = await compile();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ prompt: { systemPrompt: 'compiled' } });
    const decompiled = await app.inject({ method: 'POST', url: '/api/compiler/decompile', payload: { manifest: buildLeafManifest() } });
    expect(decompiled.json()).toEqual({ original: 'original prompt' });
  });

  it('answers a compile failure with its code, and keeps it on the task', async () => {
    script = async () => { throw new CompilerOutputError('the reply was not JSON'); };

    const response = await compile();
    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual({ error: { code: 'COMPILER_OUTPUT_INVALID', message: 'the reply was not JSON' } });

    const latest = (await app.inject({ method: 'GET', url: '/api/model-tasks/latest?tasks=compile,decompile' })).json<{ task: ModelTaskView }>().task;
    expect(latest).toMatchObject({ task: 'compile', state: 'failed', failure: { status: 422, code: 'COMPILER_OUTPUT_INVALID' } });
  });

  it('answers 202 under Prefer: respond-async, shows each model call, and is picked up as the caller\'s newest task', async () => {
    const { jobId } = await startHeldCompile(0.003);

    const running = await view(jobId);
    expect(running).toMatchObject({ task: 'compile', state: 'running', startedBy: 'starter', progress: { modelCalls: 1, spentUsd: 0.003 }, result: null });
    const latest = await app.inject({ method: 'GET', url: '/api/model-tasks/latest?tasks=compile' });
    expect(latest.json<{ task: ModelTaskView }>().task.jobId).toBe(jobId);
    // Someone else's newest task is not the caller's.
    caller = testOrgContext(ORG, 'editor', 'someone-else');
    expect((await app.inject({ method: 'GET', url: '/api/model-tasks/latest?tasks=compile' })).json()).toEqual({ task: null });
    // Nor is another organization's task readable at all.
    caller = testOrgContext(OTHER_ORG, 'admin', 'starter');
    expect((await app.inject({ method: 'GET', url: `/api/model-tasks/${jobId}` })).statusCode).toBe(404);
    caller = testOrgContext(ORG, 'editor', 'starter');
    expect((await app.inject({ method: 'POST', url: `/api/model-tasks/${jobId}/cancel` })).json()).toMatchObject({ state: 'cancelled' });
  });

  it('lets the person who asked, or an admin, cancel a task and its model call in flight, and no one else', async () => {
    const first = await startHeldCompile();
    caller = testOrgContext(ORG, 'editor', 'someone-else');
    const forbidden = await app.inject({ method: 'POST', url: `/api/model-tasks/${first.jobId}/cancel` });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json()).toMatchObject({ error: { code: 'MODEL_TASK_CANCEL_FORBIDDEN' } });
    expect((await view(first.jobId)).state).toBe('running');

    caller = testOrgContext(ORG, 'editor', 'starter');
    const byStarter = await app.inject({ method: 'POST', url: `/api/model-tasks/${first.jobId}/cancel` });
    expect(byStarter.json()).toMatchObject({ state: 'cancelled', progress: { modelCalls: 1 } });
    await expect.poll(() => first.signals[0]?.aborted).toBe(true);

    const second = await startHeldCompile();
    caller = testOrgContext(ORG, 'admin', 'an-admin');
    expect((await app.inject({ method: 'POST', url: `/api/model-tasks/${second.jobId}/cancel` })).json()).toMatchObject({ state: 'cancelled' });
    await expect.poll(() => second.signals[0]?.aborted).toBe(true);
  });

  it('cancels the task when the caller waiting for it leaves', async () => {
    const signals: AbortSignal[] = [];
    script = async (manifest, context) => {
      if (context.signal) signals.push(context.signal);
      await untilAborted(context.signal);
      context.signal?.throwIfAborted();
      return manifest;
    };
    const started = tasks.service.start(ORG, 'starter', 'compile', { manifest: buildLeafManifest() });
    const leaving = new AbortController();
    const waiting = tasks.service.waitForEnd(ORG, started.jobId, leaving.signal);
    await waitFor(started.jobId, (task) => task.state === 'running');
    leaving.abort();

    expect((await waiting).state).toBe('cancelled');
    await expect.poll(() => signals[0]?.aborted).toBe(true);
  });

  it('runs a task a shutdown interrupted again on the next worker, counting its spend on', async () => {
    let attempts = 0;
    script = async (manifest, context) => {
      attempts += 1;
      context.onSpent?.(0.001);
      if (attempts === 1) {
        await untilAborted(context.signal);
        context.signal?.throwIfAborted();
      }
      return { ...manifest, prompt: { ...manifest.prompt, systemPrompt: 'after restart' } };
    };
    const started = await compile({ prefer: 'respond-async' });
    const { jobId } = started.json<ModelTaskView>();
    await waitFor(jobId, (task) => task.progress.modelCalls === 1);

    await tasks.worker.stop();
    expect((await view(jobId)).state).toBe('queued');
    const next = tasks.startWorker();
    try {
      const ended = await waitFor(jobId, (task) => task.state === 'completed');
      expect(ended).toMatchObject({ result: { prompt: { systemPrompt: 'after restart' } }, progress: { modelCalls: 2, spentUsd: 0.002 } });
      expect(attempts).toBe(2);
    } finally {
      await next.stop();
    }
  });

  it('keeps a result saved before a shutdown, without asking the model again', async () => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    script = async (manifest, context) => {
      // The model answers just as the server stops: the result is saved, and the job handed back.
      await untilAborted(context.signal);
      finish();
      return { ...manifest, prompt: { ...manifest.prompt, systemPrompt: 'answered once' } };
    };
    const started = await compile({ prefer: 'respond-async' });
    const { jobId } = started.json<ModelTaskView>();
    await waitFor(jobId, (task) => task.state === 'running');
    await tasks.worker.stop();
    await finished;
    expect((await view(jobId)).state).toBe('queued');

    const next = tasks.startWorker();
    try {
      const ended = await waitFor(jobId, (task) => task.state === 'completed');
      expect(ended.result).toMatchObject({ prompt: { systemPrompt: 'answered once' } });
      expect(compiles).toBe(1);
    } finally {
      await next.stop();
    }
  });

  it('records a task that ran out of time as a decision of the person who asked, with what it spent', async () => {
    await tasks.worker.stop();
    const limited = tasks.startWorker({ leaseMs: 300, maxExecutionMs: 300 });
    try {
      script = async (manifest, context) => {
        context.onSpent?.(0.004);
        await untilAborted(context.signal);
        context.signal?.throwIfAborted();
        return manifest;
      };
      const started = await compile({ prefer: 'respond-async' });
      const { jobId } = started.json<ModelTaskView>();

      const ended = await waitFor(jobId, (task) => task.state === 'timed-out');
      expect(ended.progress).toEqual({ modelCalls: 1, spentUsd: 0.004 });
      const [decision] = tasks.decisions.list(ORG, { subjectKind: 'model-task', subjectId: jobId, limit: 5 });
      expect(decision).toMatchObject({ actorKind: 'person', actorId: 'starter', action: 'model-task.compile.timed-out', costUsd: 0.004, evidence: { task: 'compile', modelCalls: 1, costUsd: 0.004 } });
    } finally {
      await limited.stop();
    }
  });
});

describe('a compile task against recorded Claude', () => {
  let replay: ClaudeReplay;
  beforeAll(async () => { replay = await startClaude('cost-agents'); });
  afterAll(async () => { await replay.close(); });

  it("books the model call to the caller's organization through the spend gate, and shows it on the task", async () => {
    const db = buildTestDb();
    seedOrgs(db);
    const caps = { perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger: new SqliteCostLedger(db) };
    const compiler = new ReasoningCompiler(buildTestConfig({ defaultProvider: 'anthropic', defaultModel: CLAUDE_MODEL_ID }), { modelFactory: () => claudeModel(replay), spend: new SpendGate(caps) });
    const tasks = startModelTasks(db, { compile: compileTask(compiler) });
    try {
      // The same compile cost-agents.test.ts records, so the recorded exchange answers it.
      const manifest = buildLeafManifest({ prompt: { systemPrompt: 'You summarise customer support tickets in one sentence.', userTemplate: '{{input}}' } });
      const started = tasks.service.start(ORG, 'starter', 'compile', { manifest });
      const ended = await tasks.service.waitForEnd(ORG, started.jobId);

      expect(ended.state).toBe('completed');
      const booked = caps.ledger.todayUsed(ORG, 'compiler');
      expect(booked).toBeGreaterThan(0);
      expect(ended.progress.modelCalls).toBe(1);
      expect(ended.progress.spentUsd).toBeCloseTo(booked, 10);
    } finally {
      await tasks.stop();
      db.close();
    }
  });
});
