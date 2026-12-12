import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  CreateEvalRunSchema,
  PaginationSchema,
  type EvalRun,
} from '@promptsheon/shared';
import type { EvalRepo } from '../repos/eval.js';
import type { DatasetRepo } from '../repos/dataset.js';
import type { EvaluationAgent } from '../agents/evaluation/evaluation.js';
import type { EvalInput } from '../evaluation/evaluators.js';
import { parseBody, parseParams, parseQuery } from './validate.js';
import { fetchOutbound, validateResolvedOutboundUrl } from '../security/outbound-url.js';
import { costCapRefusalOf, type SpendGate } from '../hardening/cost-caps.js';
import { actingMemberId, organizationIdOf } from '../middleware/org-context.js';
import { registerRouteDoc } from '../openapi.js';
import {
  BackgroundEvalRuns,
  cancelReason,
  EVAL_RUN_STOPPED_ERROR,
  EvalRunAlreadyActiveError,
  EvalRunCancelForbiddenError,
  mayCancel,
  stoppedByShutdown,
} from '../application/background-eval-runs.js';
import { releaseEvaluationKey } from '../application/release-evaluation-runner.js';
import { prefersRespondAsync } from './prefer.js';
import { sendEvalRunError } from './eval-run-errors.js';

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

/** Longest wait for an agent endpoint to answer one case. */
const ACTUAL_ENDPOINT_TIMEOUT_MS = 15_000;
/** Largest answer an agent endpoint may give for one case. */
const MAX_ACTUAL_BYTES = 2 * 1024 * 1024;

/** How an external run ended: scored, failed at its endpoint or scorer, or stopped (cancelled or interrupted). */
type ExternalRunEnd =
  | { kind: 'completed'; run: EvalRun }
  | { kind: 'failed' }
  | { kind: 'stopped'; run: EvalRun | null };

/** The key an external run works under in {@link BackgroundEvalRuns}. */
function externalRunKey(runId: string): string {
  return `eval-run:${runId}`;
}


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
 *
 * `POST /api/eval/run` scores in the background (`background`), so the run outlives the request;
 * `POST /api/eval-runs/:id/cancel` stops it, or the release evaluation a release run belongs to.
 */
export function registerEvalRoutes(
  app: FastifyInstance,
  repo: EvalRepo,
  evalAgent: EvaluationAgent,
  config: EvalRouteConfig = { allowedHosts: [], allowPrivateNetworks: true },
  datasetRepo?: DatasetRepo,
  spend?: SpendGate,
  background: BackgroundEvalRuns = new BackgroundEvalRuns(),
) {
  /** The judges of one run, billed to its organization; with `signal`, they stop when the run does, a call in flight included. */
  const billedAgent = (organizationId: string | undefined, signal?: AbortSignal): EvaluationAgent =>
    evalAgent.billedTo(spend, { orgId: organizationId, capabilityId: EVAL_JUDGE_CAPABILITY }, undefined, signal);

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

    const alreadyStarted = () =>
      reply.code(409).send({ error: { code: 'EVAL_RUN_STARTED', message: 'the eval run was already started; create a new run to score again' } });
    const key = externalRunKey(evalRunId);
    let claimed: EvalRun | null;
    try {
      claimed = background.claim(key, organizationId, () => repo.claimRun(evalRunId, actingMemberId(request), cases.length));
    } catch (error) {
      if (error instanceof EvalRunAlreadyActiveError) return alreadyStarted();
      const sent = sendEvalRunError(reply, error);
      if (sent) return sent;
      throw error;
    }
    if (!claimed) return alreadyStarted();

    const getActual = (signal: AbortSignal) => async (inputs: Record<string, unknown>): Promise<string> => {
      const res = await fetchOutbound(outbound.url.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(inputs),
        signal: AbortSignal.any([signal, AbortSignal.timeout(ACTUAL_ENDPOINT_TIMEOUT_MS)]),
      }, outboundPolicy);
      if (!res.ok) throw new Error(`actual endpoint returned ${res.status}`);
      const body = await res.arrayBuffer();
      if (body.byteLength > MAX_ACTUAL_BYTES) throw new Error('actual endpoint response exceeds 2 MiB');
      return new TextDecoder().decode(body);
    };

    const score = async (signal: AbortSignal): Promise<ExternalRunEnd> => {
      let result: EvalRun;
      try {
        result = await billedAgent(organizationId, signal).runEval(
          claimed,
          cases,
          getActual(signal),
          undefined,
          undefined,
          (caseResult) => {
            repo.addResult({
              runId: claimed.id,
              caseId: caseResult.caseId,
              seq: caseResult.seq,
              passed: caseResult.passed,
              actual: caseResult.actual,
              error: caseResult.error,
              latencyMs: caseResult.latencyMs,
            });
          },
          signal,
        );
      } catch (error) {
        if (signal.aborted) {
          if (stoppedByShutdown(signal)) repo.endRuns([claimed.id], 'interrupted', EVAL_RUN_STOPPED_ERROR);
          return { kind: 'stopped', run: repo.findRunById(claimed.id) };
        }
        app.log.error({ err: error, evalRunId: claimed.id }, 'eval run failed');
        repo.updateRun(claimed.id, { status: 'error' });
        return { kind: 'failed' };
      }
      const ended = repo.updateRun(claimed.id, result);
      // Null when the run was cancelled after its last case: the cancel stands.
      return ended ? { kind: 'completed', run: ended } : { kind: 'stopped', run: repo.findRunById(claimed.id) };
    };
    const done = background.launch({
      key, organizationId, heartbeat: () => repo.heartbeatRuns([claimed.id]), running: () => repo.anyRunRunning([claimed.id]), work: score,
    });

    if (prefersRespondAsync(request)) {
      return reply.code(202).header('location', `/api/eval-runs/${claimed.id}`).send({ run: claimed });
    }
    // The run is scored in the background: a caller that stops waiting leaves it running, and reads it later.
    const ended = await done;
    if (ended.kind === 'completed') return reply.send(ended.run);
    if (ended.kind === 'stopped') {
      return reply.code(409).send({ error: { code: 'EVAL_RUN_STOPPED', message: `the eval run ended ${ended.run?.status ?? 'cancelled'}` } });
    }
    return reply.code(502).send({ error: { code: 'EVAL_ENDPOINT_FAILED', message: 'evaluation endpoint failed' } });
  });
  registerRouteDoc({
    method: 'post',
    path: '/api/eval/run',
    summary: 'Score a created eval run against an agent endpoint, in the background; answers with the scored run when it ends, or at once with the run (202) under Prefer: respond-async',
    tags: ['evals'],
    body: RunEvalSchema,
  });

  app.post('/api/eval-runs/:id/cancel', async (request, reply) => {
    const parsedParams = parseParams(reply, EvalRunParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const organizationId = organizationIdOf(request);
    if (!organizationId) return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    const run = repo.findRunByIdInOrg(parsedParams.data.id, organizationId);
    if (!run) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Eval run not found' } });
    if (run.status !== 'running') return reply.send({ run });
    const canceller = { userId: actingMemberId(request), admin: request.orgContext?.role === 'admin' };
    if (!mayCancel(canceller, run.startedBy)) return sendEvalRunError(reply, new EvalRunCancelForbiddenError(run.id));
    // A release's datasets are evaluated as one: cancelling one of its runs cancels the rest.
    const release = run.source === 'release';
    repo.endRuns(release ? repo.runningReleaseRunIdsInOrg(run.releaseId, organizationId) : [run.id], 'cancelled', cancelReason(canceller));
    background.abort(release ? releaseEvaluationKey(run.releaseId) : externalRunKey(run.id));
    return reply.send({ run: repo.findRunByIdInOrg(run.id, organizationId) });
  });
  registerRouteDoc({
    method: 'post',
    path: '/api/eval-runs/:id/cancel',
    summary: 'Cancel an eval run that has not ended, stopping its spending; a release run cancels the rest of its release evaluation. For the member who started it or an admin; a run already ended is returned as it is',
    tags: ['evals'],
    params: EvalRunParamsSchema,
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
