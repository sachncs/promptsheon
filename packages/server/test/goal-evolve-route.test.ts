import type { OrgRole } from '@promptsheon/shared';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { registerGoalEvolveRoutes } from '../src/routes/goal-evolve.js';
import { EvolutionCapacityError, EvolutionInProgressError, type EvolutionOptions, type EvolutionResult } from '../src/agents/evolution/goal-evolver.js';
import { DurableExecutionService } from '../src/application/durable-execution-service.js';
import type { DurableExecutionWorker } from '../src/application/durable-execution-worker.js';
import { GoalEvolutionJobs } from '../src/application/goal-evolution-jobs.js';
import { ExecutionCheckpointRepo } from '../src/repos/execution-checkpoint.js';
import { ExecutionJobRepo } from '../src/repos/execution-job.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { AutonomyGovernor } from '../src/application/autonomy-governor.js';
import { AuditChain } from '../src/audit/chain.js';
import { DecisionStore } from '../src/repos/decisions.js';
import { UserQuotaRepo } from '../src/repos/user-quota.js';
import { buildTestDb } from './helpers/db.js';
import { buildLeafManifest, storeManifest } from './helpers/manifest.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { testOrgContext } from './helpers/org-context.js';

class StubGoalEvolver {
  calls: Array<{ manifestHash: string; options: EvolutionOptions }> = [];
  error: Error | null = null;
  /** While set, an evolution waits for it before answering. */
  gate: Promise<void> | null = null;

  async evolve(manifestHash: string, _manifest: unknown, options: EvolutionOptions): Promise<EvolutionResult> {
    this.calls.push({ manifestHash, options });
    if (this.gate) {
      // Like the real evolver, a run ends when its signal aborts.
      const stopped = new Promise<void>((resolve) => options.signal?.addEventListener('abort', () => resolve(), { once: true }));
      await Promise.race([this.gate, stopped]);
    }
    if (this.error) throw this.error;
    return { passed: true, manifestHash, bestScore: 0.9, bestManifestHash: manifestHash, iterations: 1, totalCost: 0.01, history: [], pendingApproval: false, proposals: [] };
  }
}

/** Seeds one org-scoped capability and returns the hash of its stored manifest. */
function seedManifest(db: Database.Database, repo: ManifestRepo, orgId: string, capabilityId: string): string {
  db.prepare("INSERT OR IGNORE INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')").run(orgId, orgId, orgId);
  db.prepare(`INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES (?, 'WS', '', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run(`ws-${orgId}`, orgId);
  db.prepare(`INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES (?, ?, 'P', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run(`proj-${orgId}`, `ws-${orgId}`);
  db.prepare(`INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at) VALUES (?, ?, 'C', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run(capabilityId, `proj-${orgId}`);
  return storeManifest(repo, buildLeafManifest({ metadata: { capabilityId } }), orgId, { goal: 'g' });
}

describe('POST /api/manifests/:hash/evolve', () => {
  let app: FastifyInstance;
  let evolver: StubGoalEvolver;
  let db: Database.Database;
  let orgAHash: string;
  let callerOrg: string | undefined;
  let callerRole: OrgRole;
  let callerUser: string;
  let worker: DurableExecutionWorker;
  let evolutions: DurableExecutionService;
  let decisions: DecisionStore;
  let quotas: UserQuotaRepo;

  beforeEach(async () => {
    db = buildTestDb();
    const manifestRepo = new ManifestRepo(db);
    orgAHash = seedManifest(db, manifestRepo, 'org-a', 'cap-a');
    seedManifest(db, manifestRepo, 'org-b', 'cap-b');
    callerOrg = 'org-a';
    callerRole = 'editor';
    callerUser = 'u-starter';
    evolver = new StubGoalEvolver();
    decisions = new DecisionStore(db);
    const governor = new AutonomyGovernor({ store: decisions, audit: new AuditChain(db, false) });
    quotas = new UserQuotaRepo(db);
    evolutions = new DurableExecutionService(
      new ExecutionJobRepo(db),
      { get: async () => { throw new Error('not used'); } },
      { execute: async () => { throw new Error('not used'); } },
      new ExecutionCheckpointRepo(db),
      undefined, undefined, undefined, undefined,
      quotas,
    );
    worker = evolutions.createWorker({
      pollMs: 5,
      goalEvolutions: new GoalEvolutionJobs(evolver, manifestRepo, { jobs: evolutions, decisions: governor, logger: { error: () => undefined } }),
    });
    worker.start();
    app = Fastify();
    app.addHook('onRequest', async (request) => {
      if (callerOrg) request.orgContext = testOrgContext(callerOrg, callerRole, callerUser);
    });
    registerErrorHandler(app);
    registerGoalEvolveRoutes(app, { evolutions, manifestRepo });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await worker.stop();
    db.close();
  });

  it('lets only admins and editors start an evolution, which spends money', async () => {
    for (const role of ['approver', 'viewer'] as const) {
      callerRole = role;
      const response = await app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolve`, payload: {} });
      expect(response.statusCode).toBe(403);
    }
    expect(evolver.calls).toHaveLength(0);
  });

  it('returns 422 when the body is missing', async () => {
    const response = await app.inject({ method: 'POST', url: '/api/manifests/h/evolve' });
    expect(response.statusCode).toBe(422);
  });

  it('returns 404 when the manifest hash is unknown', async () => {
    const response = await app.inject({ method: 'POST', url: '/api/manifests/unknown/evolve', payload: {} });
    expect(response.statusCode).toBe(404);
  });

  it('returns 401 without an organization context', async () => {
    callerOrg = undefined;
    const response = await app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolve`, payload: {} });
    expect(response.statusCode).toBe(401);
    expect(evolver.calls).toHaveLength(0);
  });

  it('returns 404 for another organization\'s manifest and spends nothing', async () => {
    callerOrg = 'org-b';
    const response = await app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolve`, payload: {} });
    expect(response.statusCode).toBe(404);
    expect(evolver.calls).toHaveLength(0);
  });

  it('evolves the caller\'s own manifest in proposal mode', async () => {
    const response = await app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolve`, payload: {} });
    expect(response.statusCode).toBe(200);
    expect(evolver.calls[0]?.options).toMatchObject({ organizationId: 'org-a', actorId: 'u-starter' });
  });

  it('returns 503 when the evolver throws', async () => {
    evolver.error = new Error('boom');
    const response = await app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolve`, payload: {} });
    expect(response.statusCode).toBe(503);
  });

  it('returns 409 when the manifest is already being evolved', async () => {
    evolver.error = new EvolutionInProgressError('org-a:h');
    const response = await app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolve`, payload: {} });
    expect(response.statusCode).toBe(409);
    expect((response.json() as { error: { code: string } }).error.code).toBe('EVOLUTION_IN_PROGRESS');
  });

  it('returns 429 when the concurrent-evolution limit is reached', async () => {
    evolver.error = new EvolutionCapacityError(3);
    const response = await app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolve`, payload: {} });
    expect(response.statusCode).toBe(429);
  });

  it('refuses an evolution to a person past their daily quota with 429 USER_QUOTA_EXCEEDED, and queues nothing', async () => {
    quotas.create({ organizationId: 'org-a', userId: 'u-starter', label: 'one run a day', dailyRuns: 1 });
    expect((await app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolve`, payload: {} })).statusCode).toBe(200);

    for (const headers of [{}, { prefer: 'respond-async' }]) {
      const refused = await app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolve`, headers, payload: {} });
      expect(refused.statusCode).toBe(429);
      expect(refused.json()).toEqual({ error: { code: 'USER_QUOTA_EXCEEDED', message: 'daily runs quota exceeded (2/1)' } });
    }
    expect(db.prepare('SELECT COUNT(*) AS count FROM execution_jobs').get()).toEqual({ count: 1 });
    expect(evolver.calls).toHaveLength(1);

    // An evolution the platform starts names no person, so no one's quota refuses it.
    const platform = evolutions.submitGoalEvolution({
      organizationId: 'org-a',
      goalEvolution: { manifestHash: orgAHash, maxIterations: 1, cooldownMs: 0, costBudget: 1 },
    });
    expect(platform).toMatchObject({ actorId: null, state: 'queued' });
  });

  describe('what an evolution holds against its starter\'s daily cost', () => {
    const holdOf = (jobId: string) => db.prepare('SELECT reserved_tokens AS tokens, reserved_cost_micros AS costMicros FROM user_quota_reservations WHERE execution_job_id = ?').get(jobId) as
      { tokens: number; costMicros: number } | undefined;
    const evolveAsync = (hash: string, costBudget: number) => app.inject({
      method: 'POST', url: `/api/manifests/${hash}/evolve`, headers: { prefer: 'respond-async' }, payload: { costBudget },
    });
    const stateOf = (jobId: string): string | undefined => evolutions.findJob('org-a', jobId)?.state;
    async function until(done: () => boolean): Promise<void> {
      for (let attempt = 0; attempt < 400 && !done(); attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(done()).toBe(true);
    }

    it('holds its whole cost budget while it runs, so evolutions started at once cannot together overspend the allowance', async () => {
      const otherHash = storeManifest(new ManifestRepo(db), buildLeafManifest({ id: 'second', metadata: { capabilityId: 'cap-a' } }), 'org-a', { goal: 'g2' });
      quotas.create({ organizationId: 'org-a', userId: 'u-starter', label: 'a dollar and a half', dailyCostMicros: 1_500_000 });
      let open = (): void => undefined;
      evolver.gate = new Promise((resolve) => { open = resolve; });

      const first = await evolveAsync(orgAHash, 1);
      expect(first.statusCode).toBe(202);
      const firstId = (first.json() as { jobId: string }).jobId;
      expect(holdOf(firstId)).toEqual({ tokens: 0, costMicros: 1_000_000 });

      const overspending = await evolveAsync(otherHash, 1);
      expect(overspending.statusCode).toBe(429);
      expect(overspending.json()).toEqual({ error: { code: 'USER_QUOTA_EXCEEDED', message: 'daily cost quota exceeded (2000000/1500000)' } });

      const fitting = await evolveAsync(otherHash, 0.5);
      expect(fitting.statusCode).toBe(202);
      const fittingId = (fitting.json() as { jobId: string }).jobId;
      expect(holdOf(fittingId)).toEqual({ tokens: 0, costMicros: 500_000 });

      open();
      await until(() => stateOf(firstId) === 'completed' && stateOf(fittingId) === 'completed');
      expect(holdOf(firstId)).toBeUndefined();
      expect(holdOf(fittingId)).toBeUndefined();
      expect(quotas.holds('org-a', 'u-starter')).toEqual({ jobs: 0, tokens: 0, costMicros: 0 });
    });

    it('ends an evolution whose budget no longer fits when the worker starts it with the quota refusal, and evolves nothing', async () => {
      quotas.create({ organizationId: 'org-a', userId: 'u-starter', label: 'two dollars', dailyCostMicros: 2_000_000 });
      const reserve = quotas.reserveForJob.bind(quotas);
      let holds = 0;
      vi.spyOn(quotas, 'reserveForJob').mockImplementation((input) => {
        // The second hold is the worker's: by then the starter's allowance went to other work.
        if (++holds === 2) {
          db.prepare("UPDATE user_quotas SET daily_cost_micros = 500000 WHERE user_id = 'u-starter'").run();
        }
        return reserve(input);
      });

      const response = await app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolve`, payload: { costBudget: 1 } });
      expect(response.statusCode).toBe(429);
      expect(response.json()).toEqual({ error: { code: 'USER_QUOTA_EXCEEDED', message: 'daily cost quota exceeded (1000000/500000)' } });
      expect(evolver.calls).toHaveLength(0);
      const [job] = db.prepare('SELECT id, state, error FROM execution_jobs').all() as Array<{ id: string; state: string; error: string }>;
      expect(job).toMatchObject({ state: 'failed', error: 'USER_QUOTA_EXCEEDED: daily cost quota exceeded (1000000/500000)' });
      expect(holdOf(job!.id)).toBeUndefined();
    });
  });

  it('answers 202 at once with Prefer: respond-async, and the evolution\'s result is read later', async () => {
    let open = (): void => undefined;
    evolver.gate = new Promise((resolve) => { open = resolve; });
    const queued = await app.inject({
      method: 'POST',
      url: `/api/manifests/${orgAHash}/evolve`,
      headers: { prefer: 'respond-async' },
      payload: {},
    });
    expect(queued.statusCode).toBe(202);
    const { jobId } = queued.json() as { jobId: string };
    expect(queued.headers['location']).toBe(`/api/manifests/${orgAHash}/evolutions/${jobId}`);

    const pending = await app.inject({ method: 'GET', url: `/api/manifests/${orgAHash}/evolutions/${jobId}` });
    expect(pending.json()).toMatchObject({ jobId, result: null });
    expect(['queued', 'running']).toContain((pending.json() as { state: string }).state);

    open();
    let read = pending;
    for (let attempt = 0; attempt < 200 && (read.json() as { state: string }).state !== 'completed'; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      read = await app.inject({ method: 'GET', url: `/api/manifests/${orgAHash}/evolutions/${jobId}` });
    }
    expect(read.json()).toMatchObject({ state: 'completed', error: null, result: { passed: true, bestScore: 0.9 } });

    // Another organization cannot read it, even knowing the manifest hash and job id.
    callerOrg = 'org-b';
    const foreign = await app.inject({ method: 'GET', url: `/api/manifests/${orgAHash}/evolutions/${jobId}` });
    expect(foreign.statusCode).toBe(404);
  });

  it('admits one unfinished evolution of a manifest: a second request is refused without running', async () => {
    let open = (): void => undefined;
    evolver.gate = new Promise((resolve) => { open = resolve; });
    const first = await app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolve`, headers: { prefer: 'respond-async' }, payload: {} });
    expect(first.statusCode).toBe(202);

    const second = await app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolve`, payload: {} });
    expect(second.statusCode).toBe(409);
    expect((second.json() as { error: { code: string } }).error.code).toBe('EVOLUTION_IN_PROGRESS');
    open();
    for (let attempt = 0; attempt < 200 && evolver.calls.length < 1; attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(evolver.calls).toHaveLength(1);
  });

  it('stops a running evolution when its worker stops, so the server shuts down without waiting on it', async () => {
    evolver.gate = new Promise(() => undefined);
    await app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolve`, headers: { prefer: 'respond-async' }, payload: {} });
    for (let attempt = 0; attempt < 200 && evolver.calls.length < 1; attempt++) await new Promise((resolve) => setTimeout(resolve, 10));

    await worker.stop();

    expect(evolver.calls[0]?.options.signal?.aborted).toBe(true);
  });

  describe('cancel', () => {
    /** Starts an evolution that runs until its signal aborts, and returns its job id once the evolver has it. */
    const startHeld = async (): Promise<string> => {
      evolver.gate = new Promise(() => undefined);
      const queued = await app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolve`, headers: { prefer: 'respond-async' }, payload: {} });
      expect(queued.statusCode).toBe(202);
      await vi.waitFor(() => expect(evolver.calls).toHaveLength(1));
      return (queued.json() as { jobId: string }).jobId;
    };
    const cancel = (jobId: string) => app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolutions/${jobId}/cancel` });
    const read = async (jobId: string) => (await app.inject({ method: 'GET', url: `/api/manifests/${orgAHash}/evolutions/${jobId}` })).json() as { state: string; startedBy: string | null };
    const cancelDecisions = () => decisions.list('org-a', { limit: 10 }).filter((decision) => decision.action === 'goal-evolution.cancelled');

    it('lets the member who started an evolution cancel it: its model calls are aborted, and it is recorded with what it spent', async () => {
      const jobId = await startHeld();
      expect(await read(jobId)).toMatchObject({ state: 'running', startedBy: 'u-starter' });

      callerRole = 'viewer';
      const cancelled = await cancel(jobId);
      expect(cancelled.statusCode).toBe(200);
      expect(cancelled.json()).toMatchObject({ jobId, state: 'cancelled', startedBy: 'u-starter' });
      expect(evolver.calls[0]?.options.signal?.aborted).toBe(true);

      await vi.waitFor(() => expect(cancelDecisions()).toHaveLength(1));
      expect(cancelDecisions()[0]).toMatchObject({
        actorKind: 'person', actorId: 'u-starter', subjectKind: 'manifest', subjectId: orgAHash, costUsd: 0.01,
        evidence: { jobId, iterations: 1, costUsd: 0.01, budgetUsd: 1 },
      });
      expect(await read(jobId)).toMatchObject({ state: 'cancelled' });
    });

    it('refuses a cancel from another member, but not from an admin', async () => {
      const jobId = await startHeld();
      callerUser = 'u-other';
      const forbidden = await cancel(jobId);
      expect(forbidden.statusCode).toBe(403);
      expect(forbidden.json()).toMatchObject({ error: { code: 'EVOLUTION_CANCEL_FORBIDDEN' } });
      expect(evolver.calls[0]?.options.signal?.aborted).toBe(false);

      callerRole = 'admin';
      expect((await cancel(jobId)).json()).toMatchObject({ state: 'cancelled' });
      await vi.waitFor(() => expect(cancelDecisions()).toEqual([expect.objectContaining({ actorId: 'u-starter', evidence: expect.objectContaining({ startedBy: 'u-starter', cancelledBy: 'u-other' }) })]));
    });

    it('records the cancel of an evolution queued before its starter was recorded as the decision of the admin who cancelled it', async () => {
      // Evolutions queued before starters were recorded have none.
      evolver.gate = new Promise(() => undefined);
      const jobId = evolutions.submitGoalEvolution({ organizationId: 'org-a', goalEvolution: { manifestHash: orgAHash, maxIterations: 5, cooldownMs: 1000, costBudget: 1 } }).id;
      await vi.waitFor(() => expect(evolver.calls).toHaveLength(1));
      expect(await read(jobId)).toMatchObject({ state: 'running', startedBy: null });

      // With no starter, only an admin may cancel it.
      const forbidden = await cancel(jobId);
      expect(forbidden.statusCode).toBe(403);
      expect(evolver.calls[0]?.options.signal?.aborted).toBe(false);

      callerRole = 'admin';
      callerUser = 'u-admin';
      expect((await cancel(jobId)).json()).toMatchObject({ jobId, state: 'cancelled', startedBy: null });
      await vi.waitFor(() => expect(cancelDecisions()).toHaveLength(1));
      expect(cancelDecisions()[0]).toMatchObject({
        actorKind: 'person', actorId: 'u-admin', subjectKind: 'manifest', subjectId: orgAHash, costUsd: 0.01,
        reason: expect.stringContaining('queued before its starter was recorded'),
        evidence: { jobId, iterations: 1, costUsd: 0.01, budgetUsd: 1, startedBy: null, cancelledBy: 'u-admin' },
      });
    });

    it('returns an evolution that already ended as it is, records nothing, and hides another organization\'s', async () => {
      const done = await app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolve`, payload: {} });
      expect(done.statusCode).toBe(200);
      const latest = await app.inject({ method: 'GET', url: `/api/manifests/${orgAHash}/evolutions/latest` });
      const { jobId } = latest.json() as { jobId: string };
      expect(latest.json()).toMatchObject({ state: 'completed', startedBy: 'u-starter', result: { passed: true } });

      callerUser = 'u-other';
      expect((await cancel(jobId)).json()).toMatchObject({ jobId, state: 'completed' });
      expect(cancelDecisions()).toEqual([]);
      callerOrg = 'org-b';
      expect((await cancel(jobId)).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: `/api/manifests/${orgAHash}/evolutions/latest` })).statusCode).toBe(404);
    });

    it('stops an evolution cancelled on another server sharing the database within about one ownership check', async () => {
      const jobId = await startHeld();
      // A second server over the same database runs no worker: its cancel only writes the job.
      const other = new DurableExecutionService(
        new ExecutionJobRepo(db),
        { get: async () => { throw new Error('not used'); } },
        { execute: async () => { throw new Error('not used'); } },
        new ExecutionCheckpointRepo(db),
      );
      const cancelledAt = performance.now();
      expect(other.cancelJob('org-a', jobId)).toMatchObject({ state: 'cancelled' });
      expect(evolver.calls[0]?.options.signal?.aborted).toBe(false);
      await vi.waitFor(() => expect(evolver.calls[0]?.options.signal?.aborted).toBe(true), { timeout: 3_000, interval: 5 });
      const stoppedAfterMs = performance.now() - cancelledAt;

      // The worker reads its job's ownership every second (DEFAULT_OWNERSHIP_CHECK_MS).
      expect(stoppedAfterMs).toBeLessThan(1_500);
      await vi.waitFor(() => expect(cancelDecisions()).toEqual([expect.objectContaining({ actorId: 'u-starter', costUsd: 0.01 })]));
    });
  });

  it('defaults the cost budget to a small dollar amount and caps it', async () => {
    await app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolve`, payload: {} });
    expect(evolver.calls[0]?.options.costBudget).toBe(1);
    const tooBig = await app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolve`, payload: { costBudget: 101 } });
    expect(tooBig.statusCode).toBe(422);
  });
});
