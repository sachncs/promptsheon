import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CreateEvalRunSchema,
  PaginationSchema,
  type DatasetCase,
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
  EvalRunResumeForbiddenError,
  mayCancel,
  stoppedByShutdown,
} from '../application/background-eval-runs.js';
import { continuedTally, remainderOf, RESULTS_PURGED_REASON, type EvalRunRemainder } from '../application/eval-run-resume.js';
import { releaseEvaluationKey, suiteEvaluationKey } from '../application/release-evaluation-runner.js';
import { prefersRespondAsync } from './prefer.js';
import { SEALED_RESULTS, sendEvalRunError } from './eval-run-errors.js';

/** Ledger capability eval-route judge spend is booked under. */
export const EVAL_JUDGE_CAPABILITY = 'eval-judge';

const ListQuerySchema = PaginationSchema.extend({
  releaseId: z.string().uuid().optional(),
  suiteId: z.string().uuid().optional(),
});

const RunEvalSchema = z.object({
  evalRunId: z.string().uuid(),
  getActualUrl: z.string().url(),
});

/** Body of `POST /api/eval-runs/:id/resume`: the agent endpoint, given again since it is never stored. */
const ResumeEvalSchema = z.object({
  getActualUrl: z.string().url(),
}).strict();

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

/**
 * A sealed dataset is the held-out test agents are graded on: its cases are
 * never sent to an endpoint a caller names, by anyone, since that endpoint
 * would receive every held-out input. A release is still evaluated on it,
 * the server executing the release's own manifest.
 */
const SEALED_EXTERNAL_RUN = {
  code: 'DATASET_SEALED',
  message: 'a sealed dataset is never sent to an agent endpoint; evaluate a release on it with POST /api/releases/:id/evaluate',
} as const;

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

  const datasetUnavailable = (reply: FastifyReply): FastifyReply =>
    reply.code(500).send({ error: { code: 'EVAL_DATASET_UNAVAILABLE', message: 'evaluation dataset repository is not configured' } });

  /**
   * Scores `cases` of the claimed external run in the background against the
   * agent endpoint, recording each case's result, and answers: at once with
   * the run (202) when the caller prefers `respond-async`, else with the
   * scored run once it ends. A continued run (`prior`) is scored over every
   * case it plans, the ones its interrupted run scored included.
   */
  const scoreInBackground = async (
    request: FastifyRequest,
    reply: FastifyReply,
    work: { run: EvalRun; cases: DatasetCase[]; organizationId: string; getActualUrl: string; prior?: Pick<EvalRunRemainder, 'passed' | 'total'> },
  ): Promise<FastifyReply> => {
    const { run: claimed, cases, organizationId, prior } = work;
    const outboundPolicy = { allowedHosts: config.allowedHosts, allowPrivateNetworks: config.allowPrivateNetworks };
    const getActual = (signal: AbortSignal) => async (inputs: Record<string, unknown>): Promise<string> => {
      const res = await fetchOutbound(work.getActualUrl, {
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
      const ended = repo.updateRun(claimed.id, prior ? continuedTally(prior, result) : result);
      // Null when the run was cancelled after its last case: the cancel stands.
      return ended ? { kind: 'completed', run: ended } : { kind: 'stopped', run: repo.findRunById(claimed.id) };
    };
    const done = background.launch({
      key: externalRunKey(claimed.id),
      organizationId,
      heartbeat: () => repo.heartbeatRuns([claimed.id]),
      running: () => repo.anyRunRunning([claimed.id]),
      work: score,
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
  };

  /** The running runs a cancel of `run` ends, and the key of the work it stops: its whole evaluation, or itself. */
  const cancelScopeOf = (run: EvalRun, organizationId: string): { ids: string[]; key: string } => {
    if (run.source === 'release') return { ids: repo.runningReleaseRunIdsInOrg(run.releaseId, organizationId), key: releaseEvaluationKey(run.releaseId) };
    if (run.source === 'suite' && run.suiteId !== undefined) {
      return { ids: repo.runningSuiteRunIdsInOrg(run.suiteId, organizationId), key: suiteEvaluationKey(run.suiteId) };
    }
    return { ids: [run.id], key: externalRunKey(run.id) };
  };

  app.get('/api/eval-runs', async (request, reply) => {
    const organizationId = organizationIdOf(request);
    if (!organizationId) return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    const parsed = parseQuery(reply, ListQuerySchema, request.query);
    if (!parsed.ok) return;
    const { releaseId, suiteId, page, pageSize } = parsed.data;
    if (releaseId) return reply.send(repo.listForReleaseInOrg(releaseId, organizationId));
    if (suiteId) return reply.send(repo.listForSuiteInOrg(suiteId, organizationId));
    return reply.send(repo.listInOrg(organizationId, { page, pageSize }));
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
    if (!datasetRepo) return datasetUnavailable(reply);
    // An unknown dataset is left to createRun, which answers 404 for it.
    if (datasetRepo.findByIdInOrg(parsed.data.datasetId, organizationId)?.sealed) return reply.code(422).send({ error: SEALED_EXTERNAL_RUN });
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
    const run = repo.findRunByIdInOrg(id, organizationId);
    if (!run) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Eval run not found' } });
    if (!datasetRepo) return datasetUnavailable(reply);
    // A run's dataset is deleted with it, so a run found here has its dataset.
    if (datasetRepo.findByIdInOrg(run.datasetId, organizationId)?.sealed && request.orgContext?.role !== 'admin') {
      return reply.code(403).send({ error: SEALED_RESULTS });
    }
    // Each result carries its case's input and expected output, which the sealed check above withholds with the results.
    return reply.send(repo.findResultsWithCasesByRunIdInOrg(id, organizationId));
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
    if (!datasetRepo) return datasetUnavailable(reply);
    const dataset = datasetRepo.findByIdInOrg(evalRun.datasetId, organizationId);
    if (!dataset) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Eval dataset not found' } });
    // A run created before sealed datasets were refused at creation must not reach the endpoint either.
    if (dataset.sealed) return reply.code(422).send({ error: SEALED_EXTERNAL_RUN });
    const cases = datasetRepo.findCases(evalRun.datasetId);
    if (cases.length === 0) {
      return reply.code(422).send({ error: { code: 'EVAL_DATASET_EMPTY', message: 'evaluation dataset has no cases' } });
    }

    const alreadyStarted = () =>
      reply.code(409).send({ error: { code: 'EVAL_RUN_STARTED', message: 'the eval run was already started; create a new run to score again' } });
    const key = externalRunKey(evalRunId);
    let claimed: EvalRun | null;
    try {
      claimed = background.claim(key, organizationId, () => repo.claimRun(evalRunId, actingMemberId(request), cases.length, cases.map((testCase) => testCase.id)));
    } catch (error) {
      if (error instanceof EvalRunAlreadyActiveError) return alreadyStarted();
      const sent = sendEvalRunError(reply, error);
      if (sent) return sent;
      throw error;
    }
    if (!claimed) return alreadyStarted();

    return scoreInBackground(request, reply, { run: claimed, cases, organizationId, getActualUrl: outbound.url.toString() });
  });
  registerRouteDoc({
    method: 'post',
    path: '/api/eval/run',
    summary: 'Score a created eval run against an agent endpoint, in the background; answers with the scored run when it ends, or at once with the run (202) under Prefer: respond-async. A run on a sealed dataset is refused (422 DATASET_SEALED): its cases never leave the server',
    tags: ['evals'],
    body: RunEvalSchema,
  });

  app.post('/api/eval-runs/:id/resume', async (request, reply) => {
    const parsedParams = parseParams(reply, EvalRunParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const parsed = parseBody(reply, ResumeEvalSchema, request.body ?? {});
    if (!parsed.ok) return;
    const organizationId = organizationIdOf(request);
    if (!organizationId) return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    const run = repo.findRunByIdInOrg(parsedParams.data.id, organizationId);
    if (!run) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Eval run not found' } });
    if (run.source === 'suite') {
      return reply.code(409).send({ error: { code: 'EVAL_RUN_NOT_EXTERNAL', message: 'a suite\'s dataset run is not continued; run the suite again (POST /api/eval-suites/:id/evaluate)' } });
    }
    if (run.source !== 'external') {
      return reply.code(409).send({ error: { code: 'EVAL_RUN_NOT_EXTERNAL', message: 'a release run continues when its release is evaluated again (POST /api/releases/:id/evaluate)' } });
    }
    if (run.status !== 'interrupted' || run.resumedAs !== undefined) {
      const state = run.resumedAs === undefined ? run.status : `continued by ${run.resumedAs}`;
      return reply.code(409).send({ error: { code: 'EVAL_RUN_NOT_INTERRUPTED', message: `only an interrupted run can be resumed, once; this one is ${state}` } });
    }
    const resumer = { userId: actingMemberId(request), admin: request.orgContext?.role === 'admin' };
    if (!mayCancel(resumer, run.startedBy)) return sendEvalRunError(reply, new EvalRunResumeForbiddenError(run.id));
    // With its results gone the run would look as if it had scored nothing, and every case would be scored, and charged, again.
    if (run.resultsPurgedAt !== undefined) {
      return reply.code(409).send({ error: { code: 'EVAL_RUN_RESULTS_PURGED', message: RESULTS_PURGED_REASON } });
    }
    const outboundPolicy = { allowedHosts: config.allowedHosts, allowPrivateNetworks: config.allowPrivateNetworks };
    const outbound = await validateResolvedOutboundUrl(parsed.data.getActualUrl, outboundPolicy);
    if (!outbound.ok) {
      return reply.code(422).send({ error: { code: 'UNSAFE_OUTBOUND_URL', message: outbound.reason } });
    }
    if (!datasetRepo) return datasetUnavailable(reply);
    if (datasetRepo.findByIdInOrg(run.datasetId, organizationId)?.sealed) return reply.code(422).send({ error: SEALED_EXTERNAL_RUN });
    const next = remainderOf(repo.plannedCaseIds(run.id), repo.findResultsByRunId(run.id), datasetRepo.findCases(run.datasetId));
    if (next.kind === 'unavailable') return reply.code(422).send({ error: { code: 'EVAL_RUN_NOT_RESUMABLE', message: next.reason } });

    // The continuation is a new run, so a server still working on the interrupted one can neither beat nor end it.
    const continuationId = randomUUID();
    let continued: EvalRun | null;
    try {
      continued = background.claim(externalRunKey(continuationId), organizationId, () => repo.resumeExternalRun(run.id, continuationId, run.startedBy, organizationId));
    } catch (error) {
      const sent = sendEvalRunError(reply, error);
      if (sent) return sent;
      throw error;
    }
    if (!continued) {
      // The retention sweep may have deleted its results since they were read.
      if (repo.findRunById(run.id)?.resultsPurgedAt !== undefined) {
        return reply.code(409).send({ error: { code: 'EVAL_RUN_RESULTS_PURGED', message: RESULTS_PURGED_REASON } });
      }
      return reply.code(409).send({ error: { code: 'EVAL_RUN_NOT_INTERRUPTED', message: 'the run was resumed or ended by another request' } });
    }
    return scoreInBackground(request, reply, {
      run: continued, cases: next.remainder.cases, organizationId, getActualUrl: outbound.url.toString(), prior: next.remainder,
    });
  });
  registerRouteDoc({
    method: 'post',
    path: '/api/eval-runs/:id/resume',
    summary: 'Resume an interrupted external eval run against the agent endpoint, given again: a new run, recorded with the results the interrupted one scored, scores only the cases it had left. For the member who started it or an admin; answers like POST /api/eval/run, the new run linked by resumedFrom and resumedAs. A run whose results retention deleted is refused (409 EVAL_RUN_RESULTS_PURGED) rather than scored, and charged, again; a run on a sealed dataset is refused (422 DATASET_SEALED)',
    tags: ['evals'],
    params: EvalRunParamsSchema,
    body: ResumeEvalSchema,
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
    // A release's datasets, or a suite's, are run as one: cancelling one of its runs cancels the rest.
    const { ids, key } = cancelScopeOf(run, organizationId);
    repo.endRuns(ids, 'cancelled', cancelReason(canceller));
    background.abort(key);
    return reply.send({ run: repo.findRunByIdInOrg(run.id, organizationId) });
  });
  registerRouteDoc({
    method: 'post',
    path: '/api/eval-runs/:id/cancel',
    summary: 'Cancel an eval run that has not ended, stopping its spending; a release run cancels the rest of its release evaluation, and a suite run the rest of its suite\'s dataset run. For the member who started it or an admin; a run already ended is returned as it is',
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
