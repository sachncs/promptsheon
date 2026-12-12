import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { parseBody, parseParams } from './validate.js';
import type { FeatureFlagRepo } from '../repos/feature-flag.js';
import type { AuditChain } from '../audit/chain.js';
import { requireAdmin } from '../middleware/admin.js';

const PutFeatureFlagSchema = z.object({
  name: z.string().min(1).max(120).regex(/^[a-z0-9._-]+$/, {
    message: 'name must match /^[a-z0-9._-]+$/',
  }),
  enabled: z.boolean().default(false),
  description: z.string().max(500).optional().default(''),
  value: z.unknown().optional(),
});

const FeatureFlagInputSchema = PutFeatureFlagSchema.omit({ name: true });
const FeatureFlagNameParamsSchema = z.object({
  name: z.string().trim().min(1).max(120).regex(/^[a-z0-9._-]+$/),
});

function actorOf(request: FastifyRequest): string {
  return request.userId ?? 'system';
}

/**
 * Registers the feature flag HTTP routes on the Fastify app. Serves `GET /api/feature-flags`, `PUT
 * /api/feature-flags/:name`, `DELETE /api/feature-flags/:name`.
 */
export function registerFeatureFlagRoutes(
  app: FastifyInstance,
  deps: { repo: FeatureFlagRepo; auditChain: AuditChain },
) {
  app.get('/api/feature-flags', { preHandler: requireAdmin() }, async (_request, reply) => {
    return reply.send({ flags: deps.repo.findMany() });
  });

  app.put('/api/feature-flags/:name', { preHandler: requireAdmin() }, async (request, reply) => {
    const parsedParams = parseParams(reply, FeatureFlagNameParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { name } = parsedParams.data;
    const parsedInput = parseBody(reply, FeatureFlagInputSchema, request.body);
    if (!parsedInput.ok) return;
    const parsed = PutFeatureFlagSchema.safeParse({ ...parsedInput.data, name });
    if (!parsed.success) {
      return reply.code(422).send({ error: { code: 'VALIDATION_ERROR', message: 'Request body validation failed' } });
    }
    const flag = deps.auditChain.recordChange(
      () => ({ existed: deps.repo.find(name) !== null, saved: deps.repo.upsert(parsed.data) }),
      ({ existed }) => ({
        userId: actorOf(request),
        action: existed ? 'feature_flag.update' : 'feature_flag.create',
        resource: 'feature_flag',
        details: JSON.stringify({ name, enabled: parsed.data.enabled }),
        resourceKind: 'feature_flag',
        resourceId: name,
      }),
    ).saved;
    return reply.send(flag);
  });

  app.delete('/api/feature-flags/:name', { preHandler: requireAdmin() }, async (request, reply) => {
    const parsedParams = parseParams(reply, FeatureFlagNameParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { name } = parsedParams.data;
    const removed = deps.auditChain.recordChange(
      () => deps.repo.delete(name),
      (deleted) => deleted
        ? { userId: actorOf(request), action: 'feature_flag.delete', resource: 'feature_flag', details: JSON.stringify({ name }), resourceKind: 'feature_flag', resourceId: name }
        : null,
    );
    if (!removed) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'feature flag not found' } });
    }
    return reply.code(204).send();
  });
}
