import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseBody, parseParams, parseQuery } from './validate.js';
import { DEFAULT_ALPHA, DEFAULT_BAYES_SAMPLES, DEFAULT_MIN_CASES } from '../analysis/significance.js';
import type { ExperimentRepo } from '../repos/experiment.js';

const VariantSchema = z.object({
  label: z.string().min(1).max(120),
  config: z.record(z.string(), z.unknown()),
  weight: z.number().min(0).max(1).optional(),
});

const AssignmentSchema = z.object({
  caseId: z.string(),
  variantId: z.string(),
  outcome: z.enum(['pass', 'fail', 'borderline', 'error']),
});

const ExperimentSummaryQuerySchema = z.object({
  alpha: z.coerce.number().min(0).max(1).default(DEFAULT_ALPHA),
  bayesSamples: z.coerce.number().int().min(100).max(100_000).default(DEFAULT_BAYES_SAMPLES),
  minCases: z.coerce.number().int().min(1).max(10_000).default(DEFAULT_MIN_CASES),
});

const ReleaseParamsSchema = z.object({
  id: z.string().trim().min(1).max(255),
});

const VariantParamsSchema = z.object({
  variantId: z.string().trim().min(1).max(255),
});

/** Collaborators injected into the experiment route registration. */
export interface ExperimentDeps {
  experimentRepo: ExperimentRepo;
}

/**
 * Registers the experiment HTTP routes on the Fastify app. Serves `GET
 * /api/releases/:id/experiments`, `GET /api/releases/:id/experiments/summary`, `POST
 * /api/releases/:id/experiments`, `POST /api/experiments/:variantId/assignments`.
 */
export function registerExperimentRoutes(app: FastifyInstance, deps: ExperimentDeps): void {
  app.get('/api/releases/:id/experiments', async (request, reply) => {
    const parsedParams = parseParams(reply, ReleaseParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    return reply.send({
      variants: deps.experimentRepo.listVariants(id),
      assignments: deps.experimentRepo.listVariants(id).flatMap((v) =>
        deps.experimentRepo.listAssignments(v.id).map((a) => ({ ...a, variantLabel: v.label })),
      ),
      compare: deps.experimentRepo.compare(id),
    });
  });

  /**
   * Statistical-significance summary: which variant actually
   * beats the others, with an exact (Fisher) p-value, Wilson/Newcombe
   * intervals and a Bayesian posterior summary; arms below `minCases`
   * conclusive cases report `inconclusive`. Returns 200 with `{ summary: null }`
   * when the release has no observations yet — not 404 — because
   * "no data yet" is a normal experiment state.
   */
  app.get('/api/releases/:id/experiments/summary', async (request, reply) => {
    const parsedParams = parseParams(reply, ReleaseParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseQuery(reply, ExperimentSummaryQuerySchema, request.query);
    if (!parsed.ok) return;
    const { alpha, bayesSamples, minCases } = parsed.data;
    const summary = deps.experimentRepo.summarize(id, { alpha, bayesSamples, minCases });
    return reply.send({ summary });
  });

  app.post('/api/releases/:id/experiments', async (request, reply) => {
    const parsedParams = parseParams(reply, ReleaseParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, VariantSchema, request.body);
    if (!parsed.ok) return;
    const variant = deps.experimentRepo.createVariant({
      releaseId: id,
      label: parsed.data.label,
      config: JSON.stringify(parsed.data.config),
      weight: parsed.data.weight ?? 0.5,
    });
    return reply.code(201).send(variant);
  });

  app.post('/api/experiments/:variantId/assignments', async (request, reply) => {
    const parsedParams = parseParams(reply, VariantParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { variantId } = parsedParams.data;
    const parsed = parseBody(reply, AssignmentSchema, request.body);
    if (!parsed.ok) return;
    const a = deps.experimentRepo.recordAssignment({
      experimentId: variantId,
      caseId: parsed.data.caseId,
      variantId,
      outcome: parsed.data.outcome,
    });
    return reply.code(201).send(a);
  });
}
