import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Capability } from '@promptsheon/shared';
import type { EvolutionAgent } from '../agents/evolution/evolution.js';
import type { CapabilityRepo } from '../repos/capability.js';
import { parseBody, parseParams } from './validate.js';

/**
 * The capability-level self-evolve loop is not implemented: it had no real
 * manifest or evaluation input and promoted nothing it validated. Governed
 * evolution is served by POST /api/manifests/:hash/evolve.
 */
const SELF_EVOLVE_UNAVAILABLE = {
  error: {
    code: 'SELF_EVOLVE_NOT_IMPLEMENTED',
    message: 'Self-evolve cycles are not available; use POST /api/manifests/:hash/evolve to propose a governed revision',
  },
};

const RunCycleSchema = z.object({
  capabilityId: z.string().min(1),
});
const CapabilityParamsSchema = z.object({ capabilityId: z.string().trim().min(1).max(255) });

function requireOrganization(request: FastifyRequest, reply: FastifyReply): string | null {
  const organizationId = request.orgContext?.orgId ?? request.agentOrgId;
  if (organizationId) return organizationId;
  void reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
  return null;
}

function rejectRun(reply: FastifyReply, capability: Capability): FastifyReply {
  if (!capability.selfEvolveEnabled) {
    return reply.code(409).send({ error: { code: 'SELF_EVOLVE_DISABLED', message: 'Self-evolve is not enabled for this capability' } });
  }
  return reply.code(501).send(SELF_EVOLVE_UNAVAILABLE);
}

/** Registers the self-evolve state endpoints and the (unavailable) run endpoints. */
export function registerSelfEvolveRoutes(
  app: FastifyInstance,
  evolutionAgent: EvolutionAgent,
  capabilityRepo: CapabilityRepo,
) {
  app.post('/api/self-evolve/run', async (request, reply) => {
    const parsed = parseBody(reply, RunCycleSchema, request.body);
    if (!parsed.ok) return;
    const organizationId = requireOrganization(request, reply);
    if (!organizationId) return;
    const { capabilityId } = parsed.data;
    const capability = capabilityRepo.findByIdInOrg(capabilityId, organizationId);
    if (!capability) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Capability not found' } });
    }

    return rejectRun(reply, capability);
  });

  app.get('/api/self-evolve/:capabilityId/state', async (request, reply) => {
    const organizationId = requireOrganization(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, CapabilityParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { capabilityId } = parsedParams.data;
    if (!capabilityRepo.findByIdInOrg(capabilityId, organizationId)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Capability not found' } });
    }
    return reply.send(evolutionAgent.getState(capabilityId));
  });

  /**
   * Capability-scoped shortcuts the frontend uses:
   *   GET  /api/capabilities/:capabilityId/self-evolve          → state
   *   POST /api/capabilities/:capabilityId/self-evolve/run      → cycle
   */
  app.get('/api/capabilities/:capabilityId/self-evolve', async (request, reply) => {
    const organizationId = requireOrganization(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, CapabilityParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { capabilityId } = parsedParams.data;
    if (!capabilityRepo.findByIdInOrg(capabilityId, organizationId)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Capability not found' } });
    }
    return reply.send(evolutionAgent.getState(capabilityId));
  });

  app.post('/api/capabilities/:capabilityId/self-evolve/run', async (request, reply) => {
    const organizationId = requireOrganization(request, reply);
    const parsedParams = parseParams(reply, CapabilityParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { capabilityId } = parsedParams.data;
    if (!organizationId) return;
    const capability = capabilityRepo.findByIdInOrg(capabilityId, organizationId);
    if (!capability) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Capability not found' } });
    }
    return rejectRun(reply, capability);
  });
}
