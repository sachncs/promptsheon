import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Manifest } from '@promptsheon/shared';
import { registerGoalObservabilityRoutes } from '../src/routes/goals.js';
import type { OrgContext } from '../src/middleware/org-context.js';
import { buildLeafManifest } from './helpers/manifest.js';
import { testOrgContext } from './helpers/org-context.js';

/** Manifests owned per organization, as `ManifestRepo.findByHashInOrg` would resolve them. */
const OWNED: Record<string, string> = { 'hash-a': 'org-a', 'hash-b': 'org-b' };

function evolutionState(hash: string) {
  return {
    currentHash: hash,
    bestHash: hash,
    bestScore: 0.9,
    iteration: 2,
    history: [{ iteration: 1, score: 0.9, manifestHash: hash, at: '2026-01-01T00:00:00Z' }],
    totalCost: 0.1,
    snapshots: [],
  };
}

describe('goal observability across organizations', () => {
  let app: FastifyInstance;
  let caller: OrgContext | undefined;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    app.addHook('preHandler', async (request) => {
      if (caller) request.orgContext = caller;
    });
    registerGoalObservabilityRoutes(app, {
      goalEvolver: { getState: (hash: string) => (hash in OWNED ? evolutionState(hash) : undefined) },
      getActiveGoals: () => Object.keys(OWNED).map((manifestHash) => ({
        manifestHash, bestScore: 0.9, iterations: 2, lastUpdated: '2026-01-01T00:00:00Z',
      })),
      manifests: {
        findByHashInOrg: (hash: string, organizationId: string): Manifest | null =>
          OWNED[hash] === organizationId ? buildLeafManifest() : null,
      },
    });
    await app.ready();
  });

  afterEach(async () => {
    caller = undefined;
    await app.close();
  });

  it('lists only goals of manifests the caller\'s organization owns', async () => {
    caller = testOrgContext('org-a');
    const body = (await app.inject({ method: 'GET', url: '/api/goals' })).json() as { goals: Array<{ manifestHash: string }> };
    expect(body.goals.map((g) => g.manifestHash)).toEqual(['hash-a']);
  });

  it('does not show another organization\'s goal detail', async () => {
    caller = testOrgContext('org-b');
    expect((await app.inject({ method: 'GET', url: '/api/goals/hash-a' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/goals/hash-b' })).statusCode).toBe(200);
  });

  it('honours the list limit', async () => {
    caller = testOrgContext('org-a');
    const body = (await app.inject({ method: 'GET', url: '/api/goals?limit=1' })).json() as { goals: unknown[] };
    expect(body.goals.length).toBeLessThanOrEqual(1);
  });

  it('refuses a request without an organization', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/goals' })).statusCode).toBe(401);
  });
});
