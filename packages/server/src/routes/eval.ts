import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  CreateEvalRunSchema,
  PaginationSchema,
} from '@promptsheon/shared';
import type { EvalRepo } from '../repos/eval.js';
import type { DatasetRepo } from '../repos/dataset.js';
import type { EvaluationAgent } from '../agents/evaluation/evaluation.js';
import type { EvalInput } from '../evaluation/evaluators.js';
import { parseBody, parseParams, parseQuery } from './validate.js';
import { fetchOutbound, validateResolvedOutboundUrl } from '../security/outbound-url.js';
import { costCapRefusalOf, type SpendGate } from '../hardening/cost-caps.js';
import { organizationIdOf } from '../middleware/org-context.js';

/** Ledger capability eval-route judge spend is booked under. */
export const EVAL_JUDGE_CAPABILITY = 'eval-judge';

const ListQuerySchema = PaginationSchema.extend({
  releaseId: z.string().uuid().optional(),
});

const RunEvalSchema = z.object({
  evalRunId: z.string().uuid(),
  getActualUrl: z.string().url(),
});

const ScoreInputSchema = z.object({
  actual: z.string(),
  expected: z.string(),
  inputs: z.record(z.string(), z.unknown()).default({}),
  context: z.record(z.string(), z.unknown()).optional(),
  evaluator: z.string().optional(),
});

const EvalRunParamsSchema = z.object({ id: z.string().trim().min(1).max(255) });

/** Network policy for eval runs: hosts they may call and whether private addresses are allowed. */
export interface EvalRouteConfig {
  allowedHosts: string[];
  allowPrivateNetworks: boolean;
}

/**
 * Registers the eval HTTP routes on the Fastify app. Serves `GET /api/eval-runs`, `GET
 * /api/eval-runs/:id`, `POST /api/eval-runs`, `GET /api/eval-runs/:id/results` and 3 more.
 *
 * Judge model calls are admitted by `spend` and billed to the caller's organization. A refused
 * `POST /api/eval/score` answers 402; in `POST /api/eval/run` each refused case is recorded as
 * an errored case and the run continues without spending.
 */
export function registerEvalRoutes(
  app: FastifyInstance,
  repo: EvalRepo,
  evalAgent: EvaluationAgent,
  config: EvalRouteConfig = { allowedHosts: [], allowPrivateNetworks: true },
  datasetRepo?: DatasetRepo,
  spend?: SpendGate,
) {
  const billedAgent = (organizationId: string | undefined): EvaluationAgent =>
    evalAgent.billedTo(spend, { orgId: organizationId, capabilityId: EVAL_JUDGE_CAPABILITY });

  app.get('/api/eval-runs', async (request, reply) => {
    const organizationId = organizationIdOf(request);
    if (!organizationId) return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    const parsed = parseQuery(reply, ListQuerySchema, request.query);
    if (!parsed.ok) return;
    const { releaseId, page, pageSize } = parsed.data;
    if (releaseId) return reply.send(repo.findRunsByReleaseIdInOrg(releaseId, organizationId));
    return reply.send(repo.findManyInOrg(organizationId, { page, pageSize }));
  });

  app.get('/api/eval-runs/:id', async (request, reply) => {
    const parsedParams = parseParams(reply, EvalRunParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const organizationId = organizationIdOf(request);
    if (!organizationId) return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    const item = repo.findRunByIdInOrg(id, organizationId);
    if (!item) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    return reply.send(item);
  });

  app.post('/api/eval-runs', async (request, reply) => {
    const organizationId = organizationIdOf(request);
    if (!organizationId) return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    const parsed = parseBody(reply, CreateEvalRunSchema, request.body);
    if (!parsed.ok) return;
    // Outputs scored here come from the caller, so this run can never promote a release.
    const item = repo.createRun({ ...parsed.data, source: 'external' }, organizationId);
    if (!item) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'release or dataset not found' } });
    return reply.code(201).send(item);
  });

  app.get('/api/eval-runs/:id/results', async (request, reply) => {
    const parsedParams = parseParams(reply, EvalRunParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const organizationId = organizationIdOf(request);
    if (!organizationId) return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    if (!repo.findRunByIdInOrg(id, organizationId)) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Eval run not found' } });
    return reply.send(repo.findResultsByRunId(id));
  });

  app.post('/api/eval/run', async (request, reply) => {
    const parsed = parseBody(reply, RunEvalSchema, request.body);
    if (!parsed.ok) return;
    const { evalRunId, getActualUrl } = parsed.data;
    const organizationId = organizationIdOf(request);
    if (!organizationId) return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    const outboundPolicy = { allowedHosts: config.allowedHosts, allowPrivateNetworks: config.allowPrivateNetworks };
    const outbound = await validateResolvedOutboundUrl(getActualUrl, outboundPolicy);
    if (!outbound.ok) {
      return reply.code(422).send({ error: { code: 'UNSAFE_OUTBOUND_URL', message: outbound.reason } });
    }
    const evalRun = repo.findRunByIdInOrg(evalRunId, organizationId);
    if (!evalRun) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Eval run not found' } });
    if (!datasetRepo) {
      return reply.code(500).send({ error: { code: 'EVAL_DATASET_UNAVAILABLE', message: 'evaluation dataset repository is not configured' } });
    }
    const dataset = datasetRepo.findByIdInOrg(evalRun.datasetId, organizationId);
    if (!dataset) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Eval dataset not found' } });
    const cases = datasetRepo.findCases(evalRun.datasetId);
    if (cases.length === 0) {
      return reply.code(422).send({ error: { code: 'EVAL_DATASET_EMPTY', message: 'evaluation dataset has no cases' } });
    }

    const getActual = async (inputs: Record<string, unknown>): Promise<string> => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15_000);
      let res: Response;
      try {
        res = await fetchOutbound(outbound.url.toString(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(inputs),
          signal: controller.signal,
        }, outboundPolicy);
      } finally {
        clearTimeout(timeout);
      }
      if (!res.ok) throw new Error(`actual endpoint returned ${res.status}`);
      const body = await res.arrayBuffer();
      if (body.byteLength > 2 * 1024 * 1024) throw new Error('actual endpoint response exceeds 2 MiB');
      return new TextDecoder().decode(body);
    };

    let result;
    try {
      result = await billedAgent(organizationId).runEval(
        evalRun,
        cases,
        getActual,
        undefined,
        undefined,
        (caseResult) => {
          repo.addResult({
            runId: evalRun.id,
            caseId: caseResult.caseId,
            seq: caseResult.seq,
            passed: caseResult.passed,
            actual: caseResult.actual,
            error: caseResult.error,
            latencyMs: caseResult.latencyMs,
          });
        },
      );
    } catch {
      repo.updateRun(evalRunId, { status: 'error' });
      return reply.code(502).send({ error: { code: 'EVAL_ENDPOINT_FAILED', message: 'evaluation endpoint failed' } });
    }
    repo.updateRun(evalRunId, result);
    return reply.send(result);
  });

  app.get('/api/eval/evaluators', async (_request, reply) => {
    return reply.send({ evaluators: evalAgent.listEvaluators() });
  });

  app.post('/api/eval/score', async (request, reply) => {
    const parsed = parseBody(reply, ScoreInputSchema, request.body);
    if (!parsed.ok) return;
    const evaluatorName = parsed.data.evaluator || 'llm-judge';
    let result;
    try {
      result = await billedAgent(organizationIdOf(request) ?? undefined).evaluate({
        actual: parsed.data.actual,
        expected: parsed.data.expected,
        inputs: parsed.data.inputs,
        context: parsed.data.context,
      } satisfies EvalInput, evaluatorName);
    } catch (error) {
      const refusal = costCapRefusalOf(error);
      if (!refusal) throw error;
      request.log.warn({ reason: refusal.reason }, 'eval judge call refused by the cost caps');
      return reply.code(refusal.statusCode).send({ error: { code: refusal.code, message: refusal.message } });
    }
    if (!result) {
      return reply.code(404).send({ error: { code: 'UNKNOWN_EVALUATOR', message: evaluatorName } });
    }
    return reply.send({
      evaluator: evaluatorName,
      ...result,
    });
  });
}
