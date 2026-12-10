import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { parseBody, parseParams, parseQuery } from './validate.js';
import { DEFAULT_ALPHA, DEFAULT_BAYES_SAMPLES, DEFAULT_MIN_CASES } from '../analysis/significance.js';
import type { ExperimentRepo } from '../repos/experiment.js';
import { requireOrganizationId } from '../middleware/org-context.js';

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

const RELEASE_NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'release not found' } };

/**
 * Registers the experiment HTTP routes on the Fastify app. Serves `GET
 * /api/releases/:id/experiments`, `GET /api/releases/:id/experiments/summary`, `POST
 * /api/releases/:id/experiments`, `POST /api/experiments/:variantId/assignments`.
 *
 * Every route works within the caller's organization: another organization's release or
 * variant answers 404 exactly like a missing one.
 */
export function registerExperimentRoutes(app: FastifyInstance, deps: ExperimentDeps): void {
  /** Resolves the owned release id from the params, or replies and returns null. */
  function ownedReleaseId(request: FastifyRequest, reply: FastifyReply): string | null {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return null;
    const parsedParams = parseParams(reply, ReleaseParamsSchema, request.params);
    if (!parsedParams.ok) return null;
    const { id } = parsedParams.data;
    if (!deps.experimentRepo.isReleaseInOrg(id, organizationId)) {
      void reply.code(404).send(RELEASE_NOT_FOUND);
      return null;
    }
    return id;
  }

  app.get('/api/releases/:id/experiments', async (request, reply) => {
    const id = ownedReleaseId(request, reply);
    if (!id) return;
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
    const id = ownedReleaseId(request, reply);
    if (!id) return;
    const parsed = parseQuery(reply, ExperimentSummaryQuerySchema, request.query);
    if (!parsed.ok) return;
    const { alpha, bayesSamples, minCases } = parsed.data;
    const summary = deps.experimentRepo.summarize(id, { alpha, bayesSamples, minCases });
    return reply.send({ summary });
  });

  app.post('/api/releases/:id/experiments', async (request, reply) => {
    const id = ownedReleaseId(request, reply);
    if (!id) return;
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
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, VariantParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { variantId } = parsedParams.data;
    const parsed = parseBody(reply, AssignmentSchema, request.body);
    if (!parsed.ok) return;
    if (!deps.experimentRepo.findVariantInOrg(variantId, organizationId)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'variant not found' } });
    }
    const a = deps.experimentRepo.recordAssignment({
      experimentId: variantId,
      caseId: parsed.data.caseId,
      variantId,
      outcome: parsed.data.outcome,
    });
    return reply.code(201).send(a);
  });
}
