import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerGoalObservabilityRoutes } from '../src/routes/goals.js';
import type { GoalBasedEvolutionAgent } from '../src/agents/evolution/goal-evolver.js';
import { buildLeafManifest } from './helpers/manifest.js';
import { testOrgContext } from './helpers/org-context.js';

const OWNED_HASHES = new Set(['h1', 'h2']);

class StubAgent {
  state = new Map<string, {
    currentHash: string;
    bestHash: string;
    bestScore: number;
    iteration: number;
    history?: Array<{ iteration: number; score: number; manifestHash: string; at: string }>;
    totalCost?: number;
    snapshots?: unknown[];
  }>();
  getState(key: string) {
    return this.state.get(key);
  }
}

describe('Goal observability routes', () => {
  let app: FastifyInstance;
  let agent: StubAgent;
  let activeGoals: Array<{ manifestHash: string; bestScore: number; iterations: number; lastUpdated: string }>;

  beforeEach(async () => {
    agent = new StubAgent();
    activeGoals = [
      { manifestHash: 'h1', bestScore: 0.8, iterations: 3, lastUpdated: '2026-01-01T00:00:00Z' },
      { manifestHash: 'h2', bestScore: 0.6, iterations: 5, lastUpdated: '2026-01-02T00:00:00Z' },
    ];
    app = Fastify();
    app.addHook('preHandler', async (request) => {
      request.orgContext = testOrgContext('org-1');
    });
    registerGoalObservabilityRoutes(app, {
      goalEvolver: agent as unknown as GoalBasedEvolutionAgent,
      getActiveGoals: () => activeGoals,
      manifests: { findByHashInOrg: (hash, organizationId) => (organizationId === 'org-1' && OWNED_HASHES.has(hash) ? buildLeafManifest() : null) },
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('GET /api/goals returns active goals list', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/goals' });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { goals: Array<{ manifestHash: string }> };
    expect(body.goals).toHaveLength(2);
    expect(body.goals[0].manifestHash).toBe('h1');
  });

  it('GET /api/goals?limit=1 limits results', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/goals?limit=1' });
    expect(response.statusCode).toBe(200);
    expect((response.json() as { goals: unknown[] }).goals).toHaveLength(1);
  });

  it('GET /api/goals omits goals of manifests the organization does not own', async () => {
    activeGoals.push({ manifestHash: 'foreign', bestScore: 1, iterations: 1, lastUpdated: '2026-01-03T00:00:00Z' });
    agent.state.set('foreign', { currentHash: 'foreign', bestHash: 'foreign', bestScore: 1, iteration: 1 });
    const body = (await app.inject({ method: 'GET', url: '/api/goals' })).json() as { goals: Array<{ manifestHash: string }> };
    expect(body.goals.map((goal) => goal.manifestHash)).toEqual(['h1', 'h2']);
    expect((await app.inject({ method: 'GET', url: '/api/goals/foreign' })).statusCode).toBe(404);
  });

  it('GET /api/goals/:hash returns drill-down when state exists', async () => {
    agent.state.set('h1', { currentHash: 'h1', bestHash: 'h1', bestScore: 0.8, iteration: 3 });
    const response = await app.inject({ method: 'GET', url: '/api/goals/h1' });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { bestScore: number; iterations: number };
    expect(body.bestScore).toBe(0.8);
    expect(body.iterations).toBe(3);
  });

  it('GET /api/goals/:hash returns 404 when state missing', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/goals/missing' });
    expect(response.statusCode).toBe(404);
  });
});