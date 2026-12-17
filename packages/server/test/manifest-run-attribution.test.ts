import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import type { Execution, Manifest } from '@promptsheon/shared';
import type { ExecuteOptions, ExecutionTrace } from '../src/agents/executor/index.js';
import { selectByCanary } from '../src/application/canary-routing.js';
import type { ExecutionWorkerOptions } from '../src/application/durable-execution-worker.js';
import { ExecutionService } from '../src/application/execution-service.js';
import type { OrgContext } from '../src/middleware/org-context.js';
import { ExecutionRepo } from '../src/repos/execution.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { TraceRepo } from '../src/repos/trace.js';
import { UserAnalyticsRepo } from '../src/repos/user-analytics.js';
import { UserQuotaRepo } from '../src/repos/user-quota.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { registerExecutionRoutes } from '../src/routes/execution.js';
import { buildTestDb } from './helpers/db.js';
import { buildLeafManifest, storeManifest } from './helpers/manifest.js';
import { startManifestRunQueue, type ManifestRunQueueHarness } from './helpers/manifest-run-queue.js';
import { testOrgContext } from './helpers/org-context.js';

const ORG = 'org-runs';
const NOW = '2026-12-12T00:00:00Z';
/** Tokens and cost each scripted run reports. */
const RUN_TOKENS = 12;
const RUN_COST_USD = 0.01;

/** Polls `done` until it holds, failing after about two seconds. */
async function waitFor(done: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition not met in time');
}

/**
 * One organization with two capabilities whose versions hold the same
 * manifest: `cap-a` version 1 is released, `cap-b` version 2 is newer, so a
 * lookup by the manifest's hash alone names `cap-b`.
 */
function seed(db: Database.Database, manifestRepo: ManifestRepo, manifest: Manifest): string {
  db.prepare('INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(ORG, ORG, ORG, NOW, NOW);
  db.prepare('INSERT INTO workspaces (id, org_id, name, organization, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('ws1', ORG, 'WS', '', NOW, NOW);
  db.prepare('INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('proj1', 'ws1', 'P', '', NOW, NOW);
  for (const capability of ['cap-a', 'cap-b']) {
    db.prepare('INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(capability, 'proj1', capability, '', NOW, NOW);
  }
  const manifestHash = storeManifest(manifestRepo, manifest, ORG);
  const manifestJson = JSON.stringify(manifest);
  for (const [capability, version] of [['cap-a', 1], ['cap-b', 2]] as const) {
    db.prepare('INSERT INTO capability_versions (id, capability_id, version, manifest, manifest_hash, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(`${capability}-v${version}`, capability, version, manifestJson, manifestHash, NOW, 'tester');
  }
  db.prepare(`INSERT INTO releases (id, capability_id, capability_version, capability_version_id, manifest, environment, status, created_by, canary_percent, created_at, updated_at)
    VALUES ('rel-a', 'cap-a', 1, 'cap-a-v1', ?, 'dev', 'active', 'tester', 0, ?, ?)`).run(manifestJson, NOW, NOW);
  return manifestHash;
}

describe('manifest runs: who started them and which capability version they ran', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let runQueue: ManifestRunQueueHarness<ExecutionService>;
  let caller: OrgContext;
  let manifestHash: string;
  let quotas: UserQuotaRepo;
  /** While set, a run waits for it (or for its signal) before answering. */
  let gate: Promise<void> | null;
  /** When set, a run fails with it instead of answering. */
  let failure: Error | null;
  /** The cost ceiling each run was given, in the order they ran. */
  let caps: Array<number | undefined>;

  /** Builds the queue, worker and routes over the test database; `workerOptions` override the worker's defaults. */
  async function start(workerOptions: Partial<ExecutionWorkerOptions> = {}): Promise<void> {
    const manifestRepo = new ManifestRepo(db);
    const executionRepo = new ExecutionRepo(db);
    const execute = async (hash: string, _manifest: unknown, options: ExecuteOptions): Promise<ExecutionTrace> => {
      caps.push(options.maxCostUsd);
      if (gate) {
        const stopped = new Promise<void>((resolve) => options.signal?.addEventListener('abort', () => resolve(), { once: true }));
        await Promise.race([gate, stopped]);
        if (options.signal?.aborted) throw new Error('run stopped');
      }
      if (failure) throw failure;
      const now = new Date().toISOString();
      return {
        executionId: options.executionId, manifestHash: hash, status: 'completed', startedAt: now, endedAt: now,
        nodeResults: { root: { nodeId: 'root', status: 'completed', output: 'done', latencyMs: 1, costUsd: RUN_COST_USD, totalTokens: RUN_TOKENS, error: '' } },
        totalCost: RUN_COST_USD, totalLatencyMs: 1, totalTokens: RUN_TOKENS,
      };
    };
    runQueue = startManifestRunQueue(db, (queue, replays) => new ExecutionService(
      manifestRepo, new ReleaseRepo(db), new TraceRepo(db), executionRepo, { execute }, selectByCanary, queue,
      undefined, undefined, undefined, replays,
    ), workerOptions, quotas);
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
  }

  beforeEach(async () => {
    db = buildTestDb();
    manifestHash = seed(db, new ManifestRepo(db), buildLeafManifest({ id: 'shared-m', metadata: { capabilityId: 'cap-a' } }));
    quotas = new UserQuotaRepo(db);
    gate = null;
    failure = null;
    caps = [];
    caller = testOrgContext(ORG, 'editor', 'u-runner');
    await start();
  });
  afterEach(async () => {
    await app.close();
    await runQueue.stop();
    db.close();
  });

  const runManifest = (payload: Record<string, unknown> = {}) =>
    app.inject({ method: 'POST', url: '/api/executions', payload: { manifestHash, inputs: { input: 'hi' }, ...payload } });
  const executionsOf = async (capabilityVersionId: string): Promise<Execution[]> =>
    (await app.inject({ method: 'GET', url: `/api/executions?capabilityVersionId=${capabilityVersionId}` })).json<{ items: Execution[] }>().items;

  it('records the person who started a run on its trace, so it reaches their leaderboard row and their quota', async () => {
    expect((await runManifest()).statusCode).toBe(200);

    const traces = db.prepare('SELECT actor_id FROM trace_runs WHERE organization_id = ?').all(ORG) as Array<{ actor_id: string | null }>;
    expect(traces).toEqual([{ actor_id: 'u-runner' }]);
    expect(new UserAnalyticsRepo(db).leaderboardByOrg(ORG)).toEqual([
      expect.objectContaining({ actorId: 'u-runner', runs: 1, tokens: RUN_TOKENS }),
    ]);
    expect(quotas.usage(ORG, 'u-runner')).toEqual({ runs: 1, tokens: RUN_TOKENS, costMicros: RUN_COST_USD * 1_000_000 });
  });

  it('refuses a manifest run to a person at their daily run quota with 429 USER_QUOTA_EXCEEDED, and queues nothing', async () => {
    quotas.create({ organizationId: ORG, userId: 'u-runner', label: 'one run a day', dailyRuns: 1 });
    expect((await runManifest()).statusCode).toBe(200);

    for (const prefer of [{}, { prefer: 'respond-async' }]) {
      const refused = await app.inject({ method: 'POST', url: '/api/executions', headers: prefer, payload: { manifestHash, inputs: { input: 'again' } } });
      expect(refused.statusCode).toBe(429);
      expect(refused.json()).toEqual({ error: { code: 'USER_QUOTA_EXCEEDED', message: 'daily runs quota exceeded (2/1)' } });
    }
    expect(db.prepare('SELECT COUNT(*) AS count FROM execution_jobs WHERE organization_id = ?').get(ORG)).toEqual({ count: 1 });

    // The quota is the person's: someone else in the organization still runs.
    caller = testOrgContext(ORG, 'editor', 'u-other');
    expect((await runManifest()).statusCode).toBe(200);
  });

  it('refuses a manifest run once the tokens of the person\'s earlier manifest runs reach their daily token quota', async () => {
    quotas.create({ organizationId: ORG, userId: 'u-runner', label: 'few tokens', dailyTokens: RUN_TOKENS - 1 });
    expect((await runManifest()).statusCode).toBe(200);

    const refused = await runManifest();
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ error: { code: 'USER_QUOTA_EXCEEDED' } });
  });

  it('refuses a replay to a person at their daily quota', async () => {
    expect((await runManifest()).statusCode).toBe(200);
    const [original] = await executionsOf('cap-a-v1');
    quotas.create({ organizationId: ORG, userId: 'u-runner', label: 'one run a day', dailyRuns: 1 });

    const refused = await app.inject({ method: 'POST', url: `/api/executions/${original!.id}/replay` });
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ error: { code: 'USER_QUOTA_EXCEEDED' } });
  });

  it('lists a run under the capability version its release released, not a newer version of another capability with the same manifest', async () => {
    expect((await runManifest()).statusCode).toBe(200);

    const ran = await executionsOf('cap-a-v1');
    expect(ran).toHaveLength(1);
    expect(ran[0]).toMatchObject({ capabilityVersionId: 'cap-a-v1' });
    expect(await executionsOf('cap-b-v2')).toEqual([]);

    // A replay reruns the original's version, too.
    const replayed = await app.inject({ method: 'POST', url: `/api/executions/${ran[0]!.id}/replay` });
    expect(replayed.statusCode).toBe(201);
    expect(await executionsOf('cap-a-v1')).toHaveLength(2);
    expect(await executionsOf('cap-b-v2')).toEqual([]);
  });

  it('falls back to the manifest\'s hash only for a preview, which runs no release and so knows no version', async () => {
    db.prepare("UPDATE releases SET status = 'draft' WHERE id = 'rel-a'").run();
    expect((await runManifest({ preview: true })).statusCode).toBe(200);

    expect(await executionsOf('cap-b-v2')).toHaveLength(1);
  });
  describe('what a run holds against its starter\'s daily tokens and cost while it is in flight', () => {
    /** The run's hold, or undefined once it has none. */
    const holdOf = (jobId: string) => db.prepare('SELECT reserved_tokens AS tokens, reserved_cost_micros AS costMicros FROM user_quota_reservations WHERE execution_job_id = ?').get(jobId) as
      { tokens: number; costMicros: number } | undefined;
    const startAsync = async (): Promise<string> => {
      const started = await app.inject({ method: 'POST', url: '/api/executions', headers: { prefer: 'respond-async' }, payload: { manifestHash, inputs: { input: 'hi' } } });
      expect(started.statusCode).toBe(202);
      return started.json<{ executionId: string }>().executionId;
    };
    const stateOf = (jobId: string): string => runQueue.jobs.get(ORG, jobId).state;

    it('holds the default per-run cap of a quarter of the allowance for a run that declares no ceiling, and caps the run at it', async () => {
      quotas.create({ organizationId: ORG, userId: 'u-runner', label: 'small budget', dailyTokens: 100, dailyCostMicros: 50_000 });
      let open = (): void => undefined;
      gate = new Promise((resolve) => { open = resolve; });

      const first = await startAsync();
      expect(holdOf(first)).toEqual({ tokens: 25, costMicros: 12_500 });
      await waitFor(() => caps.length === 1);
      expect(caps).toEqual([0.0125]);
      expect(quotas.holds(ORG, 'u-runner')).toEqual({ jobs: 1, tokens: 25, costMicros: 12_500 });

      open();
      await waitFor(() => stateOf(first) === 'completed');
      // Its spend is settled on its trace and the rest of its hold is released.
      expect(holdOf(first)).toBeUndefined();
      expect(quotas.holds(ORG, 'u-runner')).toEqual({ jobs: 0, tokens: 0, costMicros: 0 });
      expect(quotas.usage(ORG, 'u-runner')).toEqual({ runs: 1, tokens: RUN_TOKENS, costMicros: RUN_COST_USD * 1_000_000 });
    });

    it('runs several of a person\'s runs at once until their holds take the whole allowance, then refuses at the door', async () => {
      quotas.create({ organizationId: ORG, userId: 'u-runner', label: 'small budget', dailyTokens: 100, dailyCostMicros: 50_000 });
      let open = (): void => undefined;
      gate = new Promise((resolve) => { open = resolve; });

      const started = [await startAsync(), await startAsync(), await startAsync(), await startAsync()];
      // A queued run holds its cap as a running one does: the organization runs two at a time, the others wait.
      expect(started.map(holdOf)).toEqual(Array(4).fill({ tokens: 25, costMicros: 12_500 }));

      const fifth = await app.inject({ method: 'POST', url: '/api/executions', headers: { prefer: 'respond-async' }, payload: { manifestHash, inputs: { input: 'again' } } });
      expect(fifth.statusCode).toBe(429);
      expect(fifth.json()).toEqual({ error: { code: 'USER_QUOTA_EXCEEDED', message: 'daily tokens quota used up (100/100)' } });
      expect(db.prepare('SELECT COUNT(*) AS count FROM execution_jobs WHERE organization_id = ?').get(ORG)).toEqual({ count: 4 });

      open();
      await waitFor(() => started.every((jobId) => stateOf(jobId) === 'completed'));
      // Each run's spend is settled and the rest of its hold released: the next run holds its cap of what is left.
      expect(quotas.usage(ORG, 'u-runner')).toMatchObject({ tokens: 4 * RUN_TOKENS, costMicros: 40_000 });
      gate = new Promise((resolve) => { open = resolve; });
      const next = await startAsync();
      expect(holdOf(next)).toEqual({ tokens: 25, costMicros: 10_000 });
      open();
      await waitFor(() => stateOf(next) === 'completed');
      expect(caps.at(-1)).toBe(0.01);
    });

    it('holds no more than is left when that is less than the per-run cap', async () => {
      quotas.create({ organizationId: ORG, userId: 'u-runner', label: 'small budget', dailyCostMicros: 50_000 });
      expect((await runManifest()).statusCode).toBe(200);
      const settled = quotas.usage(ORG, 'u-runner').costMicros;
      // Tighten the allowance so less than a quarter of it is left.
      const [policy] = quotas.listForOrg(ORG);
      quotas.update(policy!.id, { dailyCostMicros: settled + 1_000 });
      let open = (): void => undefined;
      gate = new Promise((resolve) => { open = resolve; });

      const jobId = await startAsync();
      expect(holdOf(jobId)).toEqual({ tokens: 0, costMicros: 1_000 });
      await waitFor(() => caps.length === 2);
      expect(caps[1]).toBe(0.001);
      open();
      await waitFor(() => stateOf(jobId) === 'completed');
    });

    it('holds the per-run cap the person\'s policy sets', async () => {
      const policy = quotas.create({ organizationId: ORG, userId: 'u-runner', label: 'half', dailyTokens: 100, runCapPercent: 50 });
      expect(policy.runCapPercent).toBe(50);
      let open = (): void => undefined;
      gate = new Promise((resolve) => { open = resolve; });

      const runs = [await startAsync(), await startAsync()];
      expect(runs.map(holdOf)).toEqual([{ tokens: 50, costMicros: 0 }, { tokens: 50, costMicros: 0 }]);
      expect((await runManifest()).statusCode).toBe(429);
      open();
      await waitFor(() => runs.every((jobId) => stateOf(jobId) === 'completed'));
    });

    it('ends a run whose hold no longer fits when the worker starts it with the quota refusal, not a server error', async () => {
      const policy = quotas.create({ organizationId: ORG, userId: 'u-runner', label: 'budget', dailyCostMicros: 50_000 });
      // Between the run being queued and a worker starting it, other spend of the person's uses up the day.
      const reserve = quotas.reserveForJob.bind(quotas);
      let holds = 0;
      let elsewhereUsd = 0.05;
      vi.spyOn(quotas, 'reserveForJob').mockImplementation((input) => {
        if (++holds % 2 === 0) {
          const traces = new TraceRepo(db);
          const elsewhere = traces.startRun({ organizationId: ORG, actorId: 'u-runner', name: 'spent elsewhere' });
          traces.finalize(elsewhere.id, 'success', { tokens: 1, costUsd: elsewhereUsd });
        }
        return reserve(input);
      });

      const waited = await runManifest();
      expect(waited.statusCode).toBe(429);
      expect(waited.json()).toEqual({ error: { code: 'USER_QUOTA_EXCEEDED', message: 'daily cost quota used up (50000/50000)' } });

      quotas.update(policy.id, { dailyCostMicros: 200_000 });
      elsewhereUsd = 0.15;
      const queued = await startAsync();
      await waitFor(() => stateOf(queued) === 'failed');
      const job = runQueue.jobs.get(ORG, queued);
      expect(job).toMatchObject({ state: 'failed', error: 'USER_QUOTA_EXCEEDED: daily cost quota used up (200000/200000)', attempts: 1 });
      expect(holdOf(queued)).toBeUndefined();
      // Neither run reached the model.
      expect(caps).toEqual([]);
    });

    it('releases the hold exactly once, after the trace settled the spend, however the run ends', async () => {
      quotas.create({ organizationId: ORG, userId: 'u-runner', label: 'budget', dailyCostMicros: 1_000_000 });
      const releases = vi.spyOn(quotas, 'releaseForJob');
      const ends: Record<string, (jobId: string) => Promise<void>> = {
        completed: async () => undefined,
        failed: async () => undefined,
        cancelled: async (jobId) => {
          expect((await app.inject({ method: 'POST', url: `/api/executions/${jobId}/cancel` })).statusCode).toBe(200);
        },
        'lease lost': async (jobId) => {
          db.prepare("UPDATE execution_jobs SET lease_owner = 'another-worker' WHERE id = ?").run(jobId);
        },
      };
      for (const [end, stop] of Object.entries(ends)) {
        let open = (): void => undefined;
        gate = new Promise((resolve) => { open = resolve; });
        failure = end === 'failed' ? new Error('provider down') : null;
        releases.mockClear();
        const jobId = await startAsync();
        await waitFor(() => stateOf(jobId) === 'running' && caps.length > 0);
        expect(holdOf(jobId), end).toBeDefined();
        await stop(jobId);
        open();
        await waitFor(() => releases.mock.calls.length > 0);
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(releases.mock.calls, end).toEqual([[jobId]]);
        expect(holdOf(jobId), end).toBeUndefined();
        const traces = db.prepare("SELECT status FROM trace_runs WHERE json_extract(attributes, '$.executionJobId') = ?").all(jobId) as Array<{ status: string }>;
        expect(traces, end).toHaveLength(1);
        expect(traces[0]!.status, end).not.toBe('running');
        caps = [];
      }
    });

    it('releases the hold of a run that runs out of time', async () => {
      await app.close();
      await runQueue.stop();
      await start({ leaseMs: 50, maxExecutionMs: 50 });
      quotas.create({ organizationId: ORG, userId: 'u-runner', label: 'budget', dailyCostMicros: 1_000_000 });
      gate = new Promise(() => undefined);

      const jobId = await startAsync();
      await waitFor(() => stateOf(jobId) === 'timed-out');
      expect(holdOf(jobId)).toBeUndefined();
    });

    it('holds for a replay as for a run, and releases it when the replay ends', async () => {
      expect((await runManifest()).statusCode).toBe(200);
      const [original] = await executionsOf('cap-a-v1');
      quotas.create({ organizationId: ORG, userId: 'u-runner', label: 'small budget', dailyCostMicros: 50_000 });
      let open = (): void => undefined;
      gate = new Promise((resolve) => { open = resolve; });

      const replay = await app.inject({ method: 'POST', url: `/api/executions/${original!.id}/replay`, headers: { prefer: 'respond-async' } });
      expect(replay.statusCode).toBe(202);
      const jobId = replay.json<{ run: { executionId: string } }>().run.executionId;
      expect(holdOf(jobId)).toEqual({ tokens: 0, costMicros: 12_500 });

      open();
      await waitFor(() => stateOf(jobId) === 'completed');
      expect(holdOf(jobId)).toBeUndefined();
    });
  });
});
