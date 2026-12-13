import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import type { Execution, Manifest } from '@promptsheon/shared';
import type { ExecuteOptions, ExecutionTrace } from '../src/agents/executor/index.js';
import { selectByCanary } from '../src/application/canary-routing.js';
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

  beforeEach(async () => {
    db = buildTestDb();
    const manifestRepo = new ManifestRepo(db);
    manifestHash = seed(db, manifestRepo, buildLeafManifest({ id: 'shared-m', metadata: { capabilityId: 'cap-a' } }));
    quotas = new UserQuotaRepo(db);
    const executionRepo = new ExecutionRepo(db);
    const execute = async (hash: string, _manifest: unknown, options: ExecuteOptions): Promise<ExecutionTrace> => {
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
    ), {}, quotas);
    caller = testOrgContext(ORG, 'editor', 'u-runner');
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
});
