import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerIdeaRoutes } from '../src/routes/idea.js';
import { PlannerUnavailableError, type IdeaPlannerAgent } from '../src/agents/planner/index.js';


class StubPlannerAgent {
  planCalls = 0;
  lastInput: unknown = null;
  response: unknown = { goal: 'test', nodes: [], edges: [], syntheticCases: [], passThreshold: 0.5, acceptanceCriteria: [] };

  async plan(input: unknown): Promise<unknown> {
    this.planCalls += 1;
    this.lastInput = input;
    return this.response;
  }
}

describe('POST /api/ideas/plan', () => {
  let app: FastifyInstance;
  let planner: StubPlannerAgent;

  beforeEach(async () => {
    planner = new StubPlannerAgent();
    app = Fastify();
    app.setErrorHandler((error, _request, reply) => {
      if (error.statusCode) {
        return reply.code(error.statusCode).send({ error: { code: 'APP_ERROR', message: error.message } });
      }
      return reply.code(500).send({ error: { code: 'INTERNAL_ERROR', message: error.message } });
    });
    await app.register(async (instance) => {
      await registerIdeaRoutes(instance, { planner: planner as unknown as IdeaPlannerAgent });
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('accepts a valid idea and returns the planner result', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/ideas/plan',
      payload: { idea: 'Build a code review bot' },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { goal: string };
    expect(body.goal).toBe('test');
    expect(planner.planCalls).toBe(1);
    expect((planner.lastInput as { idea: string }).idea).toBe('Build a code review bot');
  });

  it('rejects an empty idea with 422', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/ideas/plan',
      payload: { idea: '' },
    });
    expect(response.statusCode).toBe(422);
  });

  it('rejects a missing idea with 422', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/ideas/plan',
      payload: {},
    });
    expect(response.statusCode).toBe(422);
  });

  it('returns 503 when planner throws', async () => {
    const throwingPlanner = {
      plan: async () => {
        throw new Error('planner boom');
      },
    };
    const localApp = Fastify();
    localApp.setErrorHandler((error, _request, reply) => {
      if (error.statusCode) {
        return reply.code(error.statusCode).send({ error: { code: 'APP_ERROR', message: error.message } });
      }
      return reply.code(500).send({ error: { code: 'INTERNAL_ERROR', message: error.message } });
    });
    await localApp.register(async (instance) => {
      await registerIdeaRoutes(instance, { planner: throwingPlanner as unknown as IdeaPlannerAgent });
    });
    await localApp.ready();
    const response = await localApp.inject({
      method: 'POST',
      url: '/api/ideas/plan',
      payload: { idea: 'test' },
    });
    await localApp.close();
    expect(response.statusCode).toBe(503);
  });

  it('rejects more constraints than the cap', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/ideas/plan',
      payload: { idea: 'x', constraints: Array.from({ length: 21 }, (_, i) => `c${i}`) },
    });
    expect(response.statusCode).toBe(422);
    expect(planner.planCalls).toBe(0);
  });

  it('rejects too many or oversized examples', async () => {
    const tooMany = await app.inject({
      method: 'POST',
      url: '/api/ideas/plan',
      payload: { idea: 'x', examples: Array.from({ length: 11 }, () => ({ input: 'a', expected: 'b' })) },
    });
    const tooBig = await app.inject({
      method: 'POST',
      url: '/api/ideas/plan',
      payload: { idea: 'x', examples: [{ input: 'a'.repeat(10_001), expected: 'b' }] },
    });
    expect(tooMany.statusCode).toBe(422);
    expect(tooBig.statusCode).toBe(422);
  });

  it('passes a degraded plan through with 200 and its flag', async () => {
    planner.response = { goal: 'x', nodes: [], edges: [], syntheticCases: [], passThreshold: 0.5, acceptanceCriteria: [], degraded: true, degradedReason: 'model output unusable' };
    const response = await app.inject({ method: 'POST', url: '/api/ideas/plan', payload: { idea: 'x' } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ degraded: true, degradedReason: 'model output unusable' });
  });

  it('maps PlannerUnavailableError to the standard 503 error shape', async () => {
    const unavailable = {
      plan: async () => {
        throw new PlannerUnavailableError('provider down');
      },
    };
    const localApp = Fastify();
    await registerIdeaRoutes(localApp, { planner: unavailable as unknown as IdeaPlannerAgent });
    await localApp.ready();
    const response = await localApp.inject({ method: 'POST', url: '/api/ideas/plan', payload: { idea: 'x' } });
    await localApp.close();
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: { code: 'PLANNER_UNAVAILABLE', message: 'Planner failed to decompose idea' } });
  });
});
