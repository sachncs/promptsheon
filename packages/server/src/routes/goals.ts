import type { FastifyInstance } from 'fastify';
import type { GoalBasedEvolutionAgent, EvolutionSnapshot } from '../agents/evolution/goal-evolver.js';
import { parseParams, parseQuery } from './validate.js';
import { requireOrganizationId } from '../middleware/org-context.js';
import type { ManifestOrgLookup } from './manifest-approval.js';
import { z } from 'zod';

const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
});
const GoalParamsSchema = z.object({ hash: z.string().trim().min(1).max(255) });

/** Best score and iteration count the goal evolver reached for a manifest. */
export interface GoalSummary {
  manifestHash: string;
  bestScore: number;
  iterations: number;
  lastUpdated: string;
}

interface GoalDetail {
  manifestHash: string;
  bestScore: number;
  bestManifestHash: string;
  iterations: number;
  totalCost: number;
  snapshots: EvolutionSnapshot[];
  history: Array<{ iteration: number; score: number; cost: number; revised: boolean; timestamp: string }>;
}

/** Collaborators injected into the goal observability route registration. */
export interface GoalObservabilityDeps {
  goalEvolver: Pick<GoalBasedEvolutionAgent, 'getState'>;
  getActiveGoals: () => GoalSummary[];
  /**
   * Resolves a manifest within the caller's organization. A goal is visible only to the
   * organization owning its manifest; without this lookup no goal is visible.
   */
  manifests?: ManifestOrgLookup;
}

/**
 * Goal observability routes.
 * - GET /api/goals: list of in-progress / recent goal runs
 * - GET /api/goals/:hash: drill-down with iteration history + snapshots
 *
 * Goal state is cached by the agent for active requests and persisted through
 * the goal-evolution repository so observability survives process restarts.
 * Evolution state is keyed by manifest hash and a manifest belongs to exactly one
 * organization, so both routes show only goals of manifests the caller's
 * organization owns; another organization's goal answers 404.
 */
export function registerGoalObservabilityRoutes(app: FastifyInstance, deps: GoalObservabilityDeps) {
  const isOwned = (hash: string, organizationId: string): boolean =>
    deps.manifests?.findByHashInOrg(hash, organizationId) != null;

  app.get('/api/goals', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseQuery(reply, ListQuerySchema, request.query);
    if (!parsed.ok) return;
    const goals = deps.getActiveGoals().filter((goal) => isOwned(goal.manifestHash, organizationId));
    return reply.send({ goals: goals.slice(0, parsed.data.limit) });
  });

  app.get('/api/goals/:hash', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, GoalParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { hash } = parsedParams.data;
    const state = isOwned(hash, organizationId) ? deps.goalEvolver.getState(hash) : undefined;
    if (!state) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Goal state not found' } });
    }
    const detail: GoalDetail = {
      manifestHash: state.currentHash,
      bestScore: state.bestScore,
      bestManifestHash: state.bestHash,
      iterations: state.iteration,
      totalCost: state.totalCost ?? 0,
      snapshots: state.snapshots ?? [],
      history: (state.history ?? []).map((h) => ({
        iteration: h.iteration,
        score: h.score,
        cost: 0,
        revised: false,
        timestamp: h.at,
      })),
    };
    return reply.send(detail);
  });
}
