import type { FastifyInstance } from 'fastify';
import type { GoalBasedEvolutionAgent, EvolutionSnapshot } from '../agents/evolution/goal-evolver.js';
import { parseParams, parseQuery } from './validate.js';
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

/**
 * Goal observability routes.
 * - GET /api/goals: list of in-progress / recent goal runs
 * - GET /api/goals/:hash: drill-down with iteration history + snapshots
 *
 * Goal state is cached by the agent for active requests and persisted through
 * the goal-evolution repository so observability survives process restarts.
 */
export function registerGoalObservabilityRoutes(
  app: FastifyInstance,
  deps: { goalEvolver: GoalBasedEvolutionAgent; getActiveGoals: () => GoalSummary[] },
) {
  app.get('/api/goals', async (request, reply) => {
    const parsed = parseQuery(reply, ListQuerySchema, request.query);
    if (!parsed.ok) return;
    return reply.send({ goals: deps.getActiveGoals() });
  });

  app.get('/api/goals/:hash', async (request, reply) => {
    const parsedParams = parseParams(reply, GoalParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { hash } = parsedParams.data;
    const state = deps.goalEvolver.getState(hash);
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
