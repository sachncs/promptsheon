import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PLANNED_DAG_LIMITS } from '@promptsheon/shared';
import type { IdeaPlannerAgent } from '../agents/planner/index.js';
import { CostCapExceededError } from '../hardening/cost-caps.js';
import { parseBody } from './validate.js';

const MAX_CONSTRAINTS = 20;
const MAX_EXAMPLE_JSON_LENGTH = 10_000;

/** Request body of `POST /api/ideas/plan`; array lengths and example sizes are bounded. */
const PlanIdeaSchema = z.object({
  idea: z.string().min(1).max(10000),
  constraints: z.array(z.string().max(500)).max(MAX_CONSTRAINTS).optional(),
  examples: z.array(z.object({
    input: z.unknown(),
    expected: z.unknown(),
  }).refine((example) => JSON.stringify(example).length <= MAX_EXAMPLE_JSON_LENGTH, {
    message: `example exceeds ${MAX_EXAMPLE_JSON_LENGTH} characters of JSON`,
  })).max(PLANNED_DAG_LIMITS.maxCases).optional(),
});

/**
 * Register `POST /api/ideas/plan`. A degraded plan is returned with 200 and
 * its `degraded` flag set; a planner that cannot reach its model yields 503,
 * and one whose model call the cost caps refuse yields 402. Model spend is
 * billed to the caller's organization.
 */
export function registerIdeaRoutes(app: FastifyInstance, deps: { planner: IdeaPlannerAgent }) {
  app.post('/api/ideas/plan', async (request, reply) => {
    const parsed = parseBody(reply, PlanIdeaSchema, request.body);
    if (!parsed.ok) return;
    try {
      const organizationId = request.orgContext?.orgId ?? request.agentOrgId;
      const result = await deps.planner.plan(parsed.data, organizationId === undefined ? {} : { organizationId });
      if (result.degraded) {
        request.log.warn({ reason: result.degradedReason }, 'planner returned a degraded plan');
      }
      return reply.send(result);
    } catch (e) {
      if (e instanceof CostCapExceededError) {
        request.log.warn({ reason: e.reason }, 'planner call refused by the cost caps');
        return reply.code(e.statusCode).send({ error: { code: e.code, message: e.message } });
      }
      request.log.error({ err: e }, 'planner.plan failed');
      return reply.code(503).send({ error: { code: 'PLANNER_UNAVAILABLE', message: 'Planner failed to decompose idea' } });
    }
  });
}
