import { describe, it, expect, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerSelfEvolveRoutes } from '../src/routes/self-evolve.js';
import { EvolutionAgent } from '../src/agents/evolution/evolution.js';
import type { CapabilityRepo } from '../src/repos/capability.js';
import type { Capability } from '@promptsheon/shared';
import { buildTestConfig } from './helpers/config.js';

class StubRepo {
  private readonly items = new Map<string, Capability>();
  put(c: Capability) { this.items.set(c.id, c); }
  findByIdInOrg(id: string): Capability | null { return this.items.get(id) ?? null; }
}

const CAP_ID = '00000000-0000-4000-8000-0000000000aa';

function capability(selfEvolveEnabled: boolean): Capability {
  return {
    id: CAP_ID,
    projectId: 'p1',
    name: 'C',
    description: '',
    createdAt: '',
    updatedAt: '',
    selfEvolveEnabled,
    selfEvolveMinScore: 0,
    selfEvolveMaxRevisions: 0,
    selfEvolveCooldownSec: 0,
    selfEvolveTargetEnv: '',
    selfEvolveDatasetId: null,
  };
}

describe('self-evolve routes', () => {
  let app: FastifyInstance;
  let repo: StubRepo;

  beforeEach(async () => {
    repo = new StubRepo();
    repo.put(capability(true));
    app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      (request as unknown as { agentOrgId: string }).agentOrgId = 'org-test';
    });
    registerSelfEvolveRoutes(app, new EvolutionAgent(buildTestConfig(), { cas: {} as never }), repo as unknown as CapabilityRepo);
    await app.ready();
  });

  it('reports an idle state for a known capability on both paths', async () => {
    for (const url of [`/api/self-evolve/${CAP_ID}/state`, `/api/capabilities/${CAP_ID}/self-evolve`]) {
      const r = await app.inject({ method: 'GET', url });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({ status: 'idle', cycleCount: 0 });
    }
  });

  it('returns 404 for an unknown capability', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/capabilities/00000000-0000-4000-8000-deadbeef/self-evolve' });
    expect(r.statusCode).toBe(404);
  });

  it('refuses to run a cycle, saying the loop is not implemented, on both paths', async () => {
    const bodyRun = await app.inject({ method: 'POST', url: '/api/self-evolve/run', payload: { capabilityId: CAP_ID } });
    const pathRun = await app.inject({ method: 'POST', url: `/api/capabilities/${CAP_ID}/self-evolve/run`, payload: {} });
    for (const r of [bodyRun, pathRun]) {
      expect(r.statusCode).toBe(501);
      expect((r.json() as { error: { code: string } }).error.code).toBe('SELF_EVOLVE_NOT_IMPLEMENTED');
    }
  });

  it('returns 409 when self-evolve is disabled for the capability', async () => {
    repo.put(capability(false));
    const r = await app.inject({ method: 'POST', url: `/api/capabilities/${CAP_ID}/self-evolve/run`, payload: {} });
    expect(r.statusCode).toBe(409);
    expect((r.json() as { error: { code: string } }).error.code).toBe('SELF_EVOLVE_DISABLED');
  });

  it('returns 404 when running an unknown capability', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/capabilities/00000000-0000-4000-8000-deadbeef/self-evolve/run', payload: {} });
    expect(r.statusCode).toBe(404);
  });
});
