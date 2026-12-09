import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { parseBody, parseParams, parseQuery } from './validate.js';
import type { RetentionSweeper } from '../scheduler/retention-sweeper.js';
import { assertOrgScope } from '../middleware/org-context.js';

const RetentionSchema = z.object({
  organizationId: z.string(),
  days: z.number().int().min(1).max(3650),
});
const OrganizationParamsSchema = z.object({ id: z.string().trim().min(1).max(255) });
const SweepQuerySchema = z.object({ retentionClass: z.string().trim().min(1).max(80).optional() });

/** Collaborators injected into the retention route registration. */
export interface RetentionRouteDeps {
  sweeper: RetentionSweeper;
  adminOnly: (request: FastifyRequest) => boolean;
}

/**
 * Registers the retention HTTP routes on the Fastify app. Serves `GET /api/orgs/:id/retention`,
 * `PUT /api/orgs/:id/retention`, `POST /api/orgs/:id/retention/sweep`.
 */
export function registerRetentionRoutes(app: FastifyInstance, deps: RetentionRouteDeps): void {
  app.get('/api/orgs/:id/retention', async (request, reply) => {
    const parsedParams = parseParams(reply, OrganizationParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (!assertOrgScope(request, id, reply)) return;
    if (!deps.adminOnly(request)) {
      return reply.code(403).send({ error: { code: 'FORBIDDEN', message: 'admin only' } });
    }
    return reply.send({
      organizationId: id,
      retentionDays: deps.sweeper.retentionDaysFor(id),
    });
  });

  app.put('/api/orgs/:id/retention', async (request, reply) => {
    const parsedParams = parseParams(reply, OrganizationParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (!assertOrgScope(request, id, reply)) return;
    if (!deps.adminOnly(request)) {
      return reply.code(403).send({ error: { code: 'FORBIDDEN', message: 'admin only' } });
    }
    const parsed = parseBody(reply, RetentionSchema, request.body);
    if (!parsed.ok) return;
    if (parsed.data.organizationId !== id) {
      return reply.code(422).send({ error: { code: 'BAD_REQUEST', message: 'organizationId mismatch' } });
    }
    deps.sweeper.setRetentionDaysFor(id, parsed.data.days);
    return reply.send({ organizationId: id, retentionDays: parsed.data.days });
  });

  app.post('/api/orgs/:id/retention/sweep', async (request, reply) => {
    const parsedParams = parseParams(reply, OrganizationParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (!assertOrgScope(request, id, reply)) return;
    if (!deps.adminOnly(request)) {
      return reply.code(403).send({ error: { code: 'FORBIDDEN', message: 'admin only' } });
    }
    const parsedQuery = parseQuery(reply, SweepQuerySchema, request.query);
    if (!parsedQuery.ok) return;
    const results = deps.sweeper.sweepOnce(id, parsedQuery.data.retentionClass);
    return reply.send({ swept: results });
  });
}
