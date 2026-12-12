import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { SelfEvolveRefusal, SelfEvolveService } from '../application/self-evolve-service.js';
import { parseBody, parseParams, parseQuery } from './validate.js';
import { requireOrganizationId, requireRole } from '../middleware/org-context.js';

/** Starting an evolution spends the organization's money, so it is for admins and editors. */
const SPENDERS = requireRole(['admin', 'editor']);

const RunCycleSchema = z.object({
  capabilityId: z.string().trim().min(1).max(255),
});
const CapabilityParamsSchema = z.object({ capabilityId: z.string().trim().min(1).max(255) });
const HistoryQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(100).optional().default(20) });

function notFound(reply: FastifyReply): FastifyReply {
  return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Capability not found' } });
}

/** Maps a refusal onto its HTTP status and error body. */
function sendRefusal(reply: FastifyReply, refusal: SelfEvolveRefusal): FastifyReply {
  switch (refusal.kind) {
    case 'not_found':
      return notFound(reply);
    case 'disabled':
      return reply.code(409).send({ error: { code: 'SELF_EVOLVE_DISABLED', message: refusal.reason } });
    case 'in_progress':
      return reply.code(409).send({ error: { code: 'SELF_EVOLVE_IN_PROGRESS', message: 'A self-evolve cycle is already running for this capability' } });
    case 'cooldown':
      return reply
        .code(429)
        .header('retry-after', String(refusal.retryAfterSec))
        .send({ error: { code: 'SELF_EVOLVE_COOLDOWN', message: `The capability cooldown allows the next cycle in ${refusal.retryAfterSec}s` } });
    case 'revision_limit':
      return reply.code(409).send({ error: { code: 'SELF_EVOLVE_REVISION_LIMIT', message: `The active release already has ${refusal.limit} self-evolve proposals; review them or raise the limit` } });
    case 'no_active_release':
      return reply.code(409).send({ error: { code: 'SELF_EVOLVE_NO_ACTIVE_RELEASE', message: `No active release in environment '${refusal.environment}' to evolve` } });
    case 'dataset_missing':
      return reply.code(409).send({ error: { code: 'SELF_EVOLVE_DATASET_MISSING', message: `Evaluation dataset ${refusal.datasetId} does not exist` } });
    case 'invalid_manifest':
      return reply.code(422).send({ error: { code: 'SELF_EVOLVE_INVALID_MANIFEST', message: refusal.reason } });
    case 'autonomy':
      return reply.code(409).send({ error: { code: 'SELF_EVOLVE_NOT_PERMITTED', message: refusal.reason } });
  }
}

/**
 * Registers the self-evolve endpoints. A run returns 202 with the running
 * cycle; the cycle finishes in the background and its outcome appears in
 * the state and history endpoints.
 */
export function registerSelfEvolveRoutes(app: FastifyInstance, service: SelfEvolveService) {
  const run = (capabilityId: string, organizationId: string, reply: FastifyReply) => {
    const result = service.start(capabilityId, organizationId, 'manual');
    if (!result.ok) return sendRefusal(reply, result.refusal);
    return reply.code(202).send({ cycle: result.cycle, state: service.state(capabilityId, organizationId) });
  };

  const state = (capabilityId: string, organizationId: string, reply: FastifyReply) => {
    const current = service.state(capabilityId, organizationId);
    return current ? reply.send(current) : notFound(reply);
  };

  app.post('/api/self-evolve/run', { preHandler: SPENDERS }, async (request, reply) => {
    const parsed = parseBody(reply, RunCycleSchema, request.body);
    if (!parsed.ok) return;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    return run(parsed.data.capabilityId, organizationId, reply);
  });

  app.get('/api/self-evolve/:capabilityId/state', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const params = parseParams(reply, CapabilityParamsSchema, request.params);
    if (!params.ok) return;
    return state(params.data.capabilityId, organizationId, reply);
  });

  app.get('/api/capabilities/:capabilityId/self-evolve', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const params = parseParams(reply, CapabilityParamsSchema, request.params);
    if (!params.ok) return;
    return state(params.data.capabilityId, organizationId, reply);
  });

  app.get('/api/capabilities/:capabilityId/self-evolve/cycles', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const params = parseParams(reply, CapabilityParamsSchema, request.params);
    if (!params.ok) return;
    const query = parseQuery(reply, HistoryQuerySchema, request.query);
    if (!query.ok) return;
    const cycles = service.history(params.data.capabilityId, organizationId, query.data.limit);
    return cycles ? reply.send({ cycles }) : notFound(reply);
  });

  app.post('/api/capabilities/:capabilityId/self-evolve/run', { preHandler: SPENDERS }, async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const params = parseParams(reply, CapabilityParamsSchema, request.params);
    if (!params.ok) return;
    return run(params.data.capabilityId, organizationId, reply);
  });
}
