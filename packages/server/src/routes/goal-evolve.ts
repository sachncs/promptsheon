import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { EvolutionCapacityError, EvolutionInProgressError, type GoalBasedEvolutionAgent } from '../agents/evolution/goal-evolver.js';
import type { ManifestRepo } from '../repos/manifest.js';
import { parseBody, parseParams } from './validate.js';
import { NotFoundError } from '@promptsheon/shared';

const EvolveSchema = z.object({
  maxIterations: z.number().int().min(1).max(20).optional().default(5),
  cooldownMs: z.number().int().min(0).max(60_000).optional().default(1000),
  // Budgets are real dollars: the default must sit far below a typical monthly cap.
  costBudget: z.number().min(0).max(100).optional().default(1),
});
const ManifestHashParamsSchema = z.object({ hash: z.string().trim().min(1).max(255) });

/**
 * Registers the goal evolve HTTP routes on the Fastify app. Serves `POST
 * /api/manifests/:hash/evolve`.
 */
export function registerGoalEvolveRoutes(
  app: FastifyInstance,
  deps: { goalEvolver: GoalBasedEvolutionAgent; manifestRepo: ManifestRepo },
) {
  app.post('/api/manifests/:hash/evolve', async (request, reply) => {
    const parsedParams = parseParams(reply, ManifestHashParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { hash } = parsedParams.data;
    const parsed = parseBody(reply, EvolveSchema, request.body);
    if (!parsed.ok) return;
    const organizationId = request.orgContext?.orgId ?? request.agentOrgId;
    if (!organizationId) {
      return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    }
    // Org-scoped lookup: a foreign hash must be indistinguishable from a missing one.
    const manifest = deps.manifestRepo.findByHashInOrg(hash, organizationId);
    if (!manifest) {
      throw new NotFoundError('manifest', hash);
    }
    try {
      const result = await deps.goalEvolver.evolve(hash, manifest, {
        maxIterations: parsed.data.maxIterations,
        cooldownMs: parsed.data.cooldownMs,
        costBudget: parsed.data.costBudget,
        approvalMode: 'proposal',
        organizationId,
      });
      return reply.send(result);
    } catch (e) {
      if (e instanceof EvolutionInProgressError) {
        return reply.code(409).send({ error: { code: 'EVOLUTION_IN_PROGRESS', message: 'An evolution is already running for this manifest' } });
      }
      if (e instanceof EvolutionCapacityError) {
        return reply.code(429).send({ error: { code: 'EVOLUTION_CAPACITY', message: 'Too many evolutions are running; retry later' } });
      }
      request.log.error({ err: e }, 'goal evolution failed');
      return reply.code(503).send({ error: { code: 'EVOLUTION_FAILED', message: 'Goal evolution failed' } });
    }
  });
}
