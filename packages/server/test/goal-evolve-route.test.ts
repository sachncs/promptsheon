import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { registerGoalEvolveRoutes } from '../src/routes/goal-evolve.js';
import { EvolutionCapacityError, EvolutionInProgressError, type GoalBasedEvolutionAgent, type EvolutionOptions, type EvolutionResult } from '../src/agents/evolution/goal-evolver.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { buildTestDb } from './helpers/db.js';
import { buildLeafManifest, storeManifest } from './helpers/manifest.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';

class StubGoalEvolver {
  calls: Array<{ manifestHash: string; options: EvolutionOptions }> = [];
  error: Error | null = null;

  async evolve(manifestHash: string, _manifest: unknown, options: EvolutionOptions): Promise<EvolutionResult> {
    this.calls.push({ manifestHash, options });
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

  beforeEach(async () => {
    db = buildTestDb();
    const manifestRepo = new ManifestRepo(db);
    orgAHash = seedManifest(db, manifestRepo, 'org-a', 'cap-a');
    callerOrg = 'org-a';
    evolver = new StubGoalEvolver();
    app = Fastify();
    app.addHook('onRequest', async (request) => {
      if (callerOrg) (request as unknown as { agentOrgId: string }).agentOrgId = callerOrg;
    });
    registerErrorHandler(app);
    registerGoalEvolveRoutes(app, { goalEvolver: evolver as unknown as GoalBasedEvolutionAgent, manifestRepo });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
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

  it('defaults the cost budget to a small dollar amount and caps it', async () => {
    await app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolve`, payload: {} });
    expect(evolver.calls[0]?.options.costBudget).toBe(1);
    const tooBig = await app.inject({ method: 'POST', url: `/api/manifests/${orgAHash}/evolve`, payload: { costBudget: 101 } });
    expect(tooBig.statusCode).toBe(422);
  });
});
