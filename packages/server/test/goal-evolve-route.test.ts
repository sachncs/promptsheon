import type { OrgRole } from '@promptsheon/shared';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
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
  let worker: DurableExecutionWorker;

  beforeEach(async () => {
    db = buildTestDb();
    const manifestRepo = new ManifestRepo(db);
    orgAHash = seedManifest(db, manifestRepo, 'org-a', 'cap-a');
    seedManifest(db, manifestRepo, 'org-b', 'cap-b');
    callerOrg = 'org-a';
    callerRole = 'editor';
    evolver = new StubGoalEvolver();
    const evolutions = new DurableExecutionService(
      new ExecutionJobRepo(db),
      { get: async () => { throw new Error('not used'); } },
      { execute: async () => { throw new Error('not used'); } },
      new ExecutionCheckpointRepo(db),
    );
    worker = evolutions.createWorker({ pollMs: 5, goalEvolutions: new GoalEvolutionJobs(evolver, manifestRepo) });
    worker.start();
    app = Fastify();
    app.addHook('onRequest', async (request) => {
      if (callerOrg) request.orgContext = testOrgContext(callerOrg, callerRole);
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
    expect(evolver.calls[0]?.options).toMatchObject({ organizationId: 'org-a' });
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

  it('defaults the cost budget to a small dollar amount and caps it', async () => {
    await app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolve`, payload: {} });
    expect(evolver.calls[0]?.options.costBudget).toBe(1);
    const tooBig = await app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolve`, payload: { costBudget: 101 } });
    expect(tooBig.statusCode).toBe(422);
  });
});
