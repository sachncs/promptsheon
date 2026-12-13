import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { parseBody, parseParams, parseQuery } from './validate.js';
import type { RetentionSweeper } from '../scheduler/retention-sweeper.js';
import type { AuditChain } from '../audit/chain.js';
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
  /** Records a retention change in the same transaction as the change; must share the sweeper's connection. */
  auditChain: AuditChain;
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
    const { days } = parsed.data;
    // The new retention and its audit entry commit together, so a refused PUT shortens no one's retention unaudited.
    deps.auditChain.recordChange(
      () => {
        const previous = deps.sweeper.retentionDaysFor(id);
        deps.sweeper.setRetentionDaysFor(id, days);
        return previous;
      },
      (previousDays) => ({
        userId: request.userId ?? 'system',
        action: 'org.retention_update',
        resource: `org/${id}`,
        details: JSON.stringify({ organizationId: id, previousDays, days }),
        resourceKind: 'org',
        resourceId: id,
        organizationId: id,
      }),
    );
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
    const results = deps.sweeper.sweepOnce(id, parsedQuery.data.retentionClass, request.userId ?? 'system');
    return reply.send({ swept: results });
  });
}
