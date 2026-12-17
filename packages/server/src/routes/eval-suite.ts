import type { RubricGrader } from '../evaluation/rubric-judge.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  assessJudgeCalibration,
  cohensKappa,
  KAPPA_FLOOR,
  krippendorffAlpha,
  MIN_CALIBRATION_LABELS,
  usesModelJudge,
  validateRegexPattern,
  EvaluateSuiteSchema,
  SuiteDatasetsSchema,
  type GraderSpec,
} from '@promptsheon/shared';
import {
  type EvalSuiteRepo,
  type HumanReviewRepo,
} from '../repos/eval-suite.js';
import type { DatasetRepo } from '../repos/dataset.js';
import type { EvalSuiteRunEnd, EvalSuiteRunStore, EvalSuiteService } from '../application/eval-suite-service.js';
import { parseBody, parseParams, parseQuery } from './validate.js';
import { registerRouteDoc } from '../openapi.js';
import { actingMemberId, requireOrganizationId, requireRole } from '../middleware/org-context.js';
import { MAX_EXECUTED_CASES, type SubjectRunStart, type SuiteSubjectRunner } from '../application/suite-subject-runner.js';
import { prefersRespondAsync } from './prefer.js';
import { sendEvalRunError } from './eval-run-errors.js';
import type { SuiteEvaluationRefusal, SuiteEvaluationService } from '../application/suite-evaluation.js';
import { ReleaseEvaluationMisconfiguredError } from '../application/release-evaluation-runner.js';


/** Body of `POST /api/eval-suites`; exported for its input tests. */
export const CreateSuiteSchema = z.object({
  capabilityId: z.string(),
  repositoryId: z.string().nullable().optional(),
  name: z.string().min(1).max(120),
  description: z.string().max(500).optional(),
  passThreshold: z.number().min(0).max(1).optional(),
  borderlineBand: z.number().min(0).max(1).optional(),
  notes: z.string().optional(),
  initialGraders: z
    .array(
      z.object({
        name: z.string().min(1),
        kind: z.enum([
          'regex_match',
          'schema_state_check',
          'tool_call_assertion',
          'trajectory_match',
          'transcript_diff',
          'llm_rubric',
        ]),
        weight: z.number().min(0).max(1),
        config: z.discriminatedUnion('kind', [
          z.object({
            kind: z.literal('regex_match'),
            pattern: z.string().superRefine((pattern, ctx) => {
              const rejection = validateRegexPattern(pattern);
              if (rejection) ctx.addIssue({ code: 'custom', message: `unsafe regex: ${rejection}` });
            }),
            flags: z.string().optional(),
            field: z.enum(['output', 'transcript', 'metadata']),
          }),
          z.object({
            kind: z.literal('schema_state_check'),
            schema: z.record(z.string(), z.unknown()),
            jqExpr: z.string().optional(),
            field: z.enum(['output', 'finalState']),
          }),
          z.object({
            kind: z.literal('tool_call_assertion'),
            calls: z.array(z.object({
              tool: z.string().min(1),
              argsMatcher: z.record(z.string(), z.unknown()),
              resultMatcher: z.record(z.string(), z.unknown()).optional(),
            })),
          }),
          z.object({
            kind: z.literal('trajectory_match'),
            expected: z.array(z.string().min(1).max(200)).max(200),
            order: z.enum(['exact', 'in_order', 'any_order']),
            forbidden: z.array(z.string().min(1).max(200)).max(200).optional(),
            maxSteps: z.number().int().min(0).max(10_000).optional(),
          }),
          z.object({
            kind: z.literal('transcript_diff'),
            referenceTranscript: z.string(),
            ignoreTimestamps: z.boolean().optional(),
          }),
          z.object({
            kind: z.literal('llm_rubric'),
            rubric: z.string().min(1),
            model: z.string().min(1),
            anchors: z.array(z.object({
              score: z.number(),
              label: z.string(),
              description: z.string(),
            })),
          }),
        ]),
      }),
    )
    .superRefine((graders, context) => {
      graders.forEach((grader, index) => {
        if (grader.config.kind !== grader.kind) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'grader kind must match config.kind',
            path: [index, 'config', 'kind'],
          });
        }
      });
    })
    .optional(),
});

/** Zod schema for the body that starts a suite run. */
export const RunSuiteSchema = z.object({
  suiteVersionId: z.string().optional(),
  releaseId: z.string().optional(),
  n: z.number().int().min(1).max(20).optional(),
  k: z.number().int().min(1).max(10).optional(),
  trials: z
    .array(
      z.object({
        caseId: z.string().min(1).max(255),
        output: z.string().max(100_000),
        transcript: z.string().max(100_000).optional(),
        finalState: z.record(z.string(), z.unknown()).optional(),
        toolCalls: z
          .array(
            z.object({
              tool: z.string(),
              args: z.record(z.string(), z.unknown()),
              result: z.unknown().optional(),
            }),
          )
          .optional(),
        referenceTranscript: z.string().max(100_000).optional(),
      }),
    )
    .min(1, 'a suite run needs at least one trial')
    .max(100, 'a suite run may contain at most 100 trials'),
}).superRefine((body, context) => {
  // pass@k and pass^k are estimated over the trials supplied, so n and k must fit them.
  if (body.n !== undefined && body.n !== body.trials.length) {
    context.addIssue({ code: 'custom', path: ['n'], message: `n must equal the number of trials (${body.trials.length})` });
  }
  if (body.k !== undefined && body.k > body.trials.length) {
    context.addIssue({ code: 'custom', path: ['k'], message: `k must be at most the number of trials (${body.trials.length})` });
  }
});

const GateSchema = z.object({
  trials: z
    .array(
      z.object({
        caseId: z.string(),
        output: z.string(),
        transcript: z.string().optional(),
        finalState: z.record(z.string(), z.unknown()).optional(),
        toolCalls: z
          .array(
            z.object({
              tool: z.string(),
              args: z.record(z.string(), z.unknown()),
              result: z.unknown().optional(),
            }),
          )
          .optional(),
      }),
    )
    .min(1),
});

const ReviewDecisionSchema = z.object({
  decision: z.enum(['approve', 'reject']),
  notes: z.string().max(2000).optional(),
});

const ListSuiteQuerySchema = z.object({
  capabilityId: z.string().min(1).max(200).optional(),
});

const CalibrationSchema = z.object({
  a: z.array(z.string().max(100_000)).min(1).max(10_000),
  b: z.array(z.string().max(100_000)).min(1).max(10_000),
}).superRefine((value, context) => {
  if (value.a.length !== value.b.length) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'equal non-empty arrays required',
      path: ['b'],
    });
  }
});

const SuiteIdParamsSchema = z.object({
  id: z.string().min(1).max(200),
});

/** Collaborators injected into the eval suite route registration. */
export interface EvalSuiteRouteDeps {
  suiteRepo: EvalSuiteRepo;
  humanReviewRepo: HumanReviewRepo;
  /** The datasets executed runs ran, read to keep a sealed dataset's per-trial results from members other than admins. */
  datasets: Pick<DatasetRepo, 'findByIdInOrg'>;
  suiteExecution?: EvalSuiteService;
  runStore?: EvalSuiteRunStore;
  /**
   * The grader of `llm_rubric` graders, billed to the organization, whose
   * judge calls stop when `signal` aborts; without it rubrics are not evaluated.
   */
  rubricGraderFor?: (organizationId: string, signal?: AbortSignal) => RubricGrader;
  /** Executes a proposal's candidate or source on a dataset and grades it; without it executed runs are unavailable. */
  subjectRunner?: SuiteSubjectRunner;
  /** Runs a suite's datasets through the capability's current release; without it a suite only grades pasted outputs. */
  suiteEvaluations?: Pick<SuiteEvaluationService, 'targetOf' | 'start'>;
}

/** Zod schema for the body that executes one side of a mutation proposal and grades it with a suite. */
export const ExecuteSuiteSchema = z.object({
  proposalId: z.string().trim().min(1).max(255),
  subject: z.enum(['candidate', 'source']),
  datasetId: z.string().trim().min(1).max(255),
  suiteVersionId: z.string().trim().min(1).max(255).optional(),
  k: z.number().int().min(1).max(10).optional(),
}).strict();

/** Zod schema for the body that queues a random sample of a run's cases for people to label. */
export const LabelSampleSchema = z.object({ count: z.number().int().min(1).max(50) }).strict();

const RunParamsSchema = z.object({ id: z.string().min(1).max(200), runId: z.string().min(1).max(200) });

/** Members who may spend on executing agents for evidence. */
const EXECUTORS = requireRole(['admin', 'editor']);

const SUBJECT_RUN_ERRORS: Record<Exclude<SubjectRunStart['kind'], 'started'>, { status: number; code: string; message: string }> = {
  'suite-not-found': { status: 404, code: 'NOT_FOUND', message: 'suite not found' },
  'version-not-found': { status: 404, code: 'NOT_VERSION', message: 'suite has no versioned graders' },
  'proposal-not-found': { status: 404, code: 'PROPOSAL_NOT_FOUND', message: 'mutation proposal not found' },
  'candidate-required': { status: 422, code: 'CANDIDATE_REQUIRED', message: 'the proposal has no materialised candidate to execute' },
  'manifest-unavailable': { status: 422, code: 'MANIFEST_UNAVAILABLE', message: 'the manifest to execute could not be read' },
  'dataset-not-found': { status: 404, code: 'DATASET_NOT_FOUND', message: 'dataset not found' },
  'dataset-mismatch': { status: 422, code: 'DATASET_MISMATCH', message: 'the dataset belongs to a different capability than the manifest' },
  'suite-mismatch': { status: 422, code: 'SUITE_MISMATCH', message: 'the suite belongs to a different capability than the manifest' },
  'no-cases': { status: 422, code: 'NO_CASES', message: 'the dataset has no cases to execute' },
  'too-many-cases': { status: 422, code: 'TOO_MANY_CASES', message: `an executed run may run at most ${MAX_EXECUTED_CASES} cases` },
};

const SUITE_EVALUATION_ERRORS: Record<Exclude<SuiteEvaluationRefusal['kind'], 'sealed'>, { status: number; code: string; message: string }> = {
  'suite-not-found': { status: 404, code: 'NOT_FOUND', message: 'suite not found' },
  'version-not-found': { status: 404, code: 'NOT_VERSION', message: 'suite has no versioned graders' },
  'no-datasets': { status: 422, code: 'NO_DATASETS', message: 'the suite runs no datasets; pick at least one dataset of its capability' },
  'no-release': { status: 422, code: 'NO_RELEASE', message: 'the capability has no release to run; create a release of it first' },
  'release-not-found': { status: 404, code: 'RELEASE_NOT_FOUND', message: 'release not found' },
  'release-mismatch': { status: 422, code: 'RELEASE_MISMATCH', message: 'the release belongs to a different capability than the suite' },
  'already-running': { status: 409, code: 'EVALUATION_RUNNING', message: 'the suite is already running its datasets' },
};

/**
 * Registers the eval suite HTTP routes on the Fastify app. Serves `GET /api/eval-suites`, `POST
 * /api/eval-suites`, `GET /api/eval-suites/:id/runs`, `GET /api/eval-suites/:id/runs/:runId` and 9
 * more.
 */
export function registerEvalSuiteRoutes(
  app: FastifyInstance,
  deps: EvalSuiteRouteDeps,
): void {
  /**
   * Whether the caller sees only the aggregate scores of a run that executed
   * the cases of `datasetId`: a sealed dataset's per-trial results reveal its
   * held-out answers, so only admins see them. A dataset no longer found is
   * treated as sealed.
   */
  const trialsWithheld = (request: FastifyRequest, organizationId: string, datasetId: string | null): boolean =>
    datasetId !== null && request.orgContext?.role !== 'admin' && (deps.datasets.findByIdInOrg(datasetId, organizationId)?.sealed ?? true);

  app.get('/api/eval-suites', async (request, reply) => {
    const parsed = parseQuery(reply, ListSuiteQuerySchema, request.query);
    if (!parsed.ok) return;
    const { capabilityId } = parsed.data;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    return reply.send(deps.suiteRepo.listInOrg(organizationId, capabilityId));
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/eval-suites',
    summary: 'List eval suites (?capabilityId=... to filter)',
    tags: ['evals'],
  });

  app.post('/api/eval-suites', async (request, reply) => {
    const parsed = parseBody(reply, CreateSuiteSchema, request.body);
    if (!parsed.ok) return;
    const initial: GraderSpec[] = (parsed.data.initialGraders ?? []).map((g) => ({
      name: g.name,
      kind: g.kind,
      weight: g.weight,
      config: g.config,
    }));
    const input = {
      capabilityId: parsed.data.capabilityId,
      repositoryId: parsed.data.repositoryId ?? null,
      name: parsed.data.name,
      description: parsed.data.description ?? null,
      passThreshold: parsed.data.passThreshold ?? 0.92,
      borderlineBand: parsed.data.borderlineBand ?? 0.05,
      createdBy: actingMemberId(request),
      initialGraders: initial,
      notes: parsed.data.notes ?? null,
    };
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const out = deps.suiteRepo.createInOrg(input, organizationId);
    if (!out) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'capability not found' } });
    return reply.code(201).send(out);
  });
  registerRouteDoc({
    method: 'post',
    path: '/api/eval-suites',
    summary: 'Create an eval suite with version-1 grader config',
    tags: ['evals'],
    body: CreateSuiteSchema,
  });

  app.get('/api/eval-suites/:id/runs', async (request, reply) => {
    const parsed = parseParams(reply, SuiteIdParamsSchema, request.params);
    if (!parsed.ok) return;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const suite = deps.suiteRepo.findByIdInOrg(parsed.data.id, organizationId);
    if (!suite) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'suite not found' } });
    return reply.send({ items: deps.suiteRepo.listRunsInOrg(suite.id, organizationId) });
  });
  registerRouteDoc({ method: 'get', path: '/api/eval-suites/:id/runs', summary: 'List durable runs for an evaluation suite', tags: ['evals'] });

  app.get('/api/eval-suites/:id/runs/:runId', async (request, reply) => {
    // Run ids are `run-<uuid>`, so they are read as the run routes' other ids are.
    const parsed = parseParams(reply, RunParamsSchema, request.params);
    if (!parsed.ok) return;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const suite = deps.suiteRepo.findByIdInOrg(parsed.data.id, organizationId);
    if (!suite) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'suite not found' } });
    const run = deps.suiteRepo.findRunInOrg(parsed.data.runId, organizationId);
    if (!run || run.suiteId !== suite.id) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'suite run not found' } });
    // The run itself (status, progress, scores) stays readable, so a member can follow a sealed run.
    if (trialsWithheld(request, organizationId, run.datasetId)) return reply.send({ run, results: [], resultsWithheld: true });
    return reply.send({ run, results: deps.suiteRepo.listTrialResults(run.id), resultsWithheld: false });
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/eval-suites/:id/runs/:runId',
    summary: 'Fetch a durable suite run and trial results. For a run that executed a sealed dataset\'s cases, only admins get the trial results; everyone else gets the run with results: [] and resultsWithheld: true',
    tags: ['evals'],
  });

  app.get('/api/eval-suites/:id', async (request, reply) => {
    const parsed = parseParams(reply, SuiteIdParamsSchema, request.params);
    if (!parsed.ok) return;
    const { id } = parsed.data;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const suite = deps.suiteRepo.findByIdInOrg(id, organizationId);
    if (!suite) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'suite not found' } });
    const target = deps.suiteEvaluations?.targetOf(suite, organizationId, { admin: request.orgContext?.role === 'admin' });
    return reply.send({ suite, versions: deps.suiteRepo.listVersions(id), ...(target ?? {}) });
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/eval-suites/:id',
    summary: 'Fetch a suite, its version history, the datasets it runs (a sealed one\'s case count only for admins) and the release running it would execute (null when the capability has none)',
    tags: ['evals'],
  });

  app.put('/api/eval-suites/:id/datasets', async (request, reply) => {
    const parsedParams = parseParams(reply, SuiteIdParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const parsed = parseBody(reply, SuiteDatasetsSchema, request.body ?? {});
    if (!parsed.ok) return;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const suite = deps.suiteRepo.findByIdInOrg(parsedParams.data.id, organizationId);
    if (!suite || !deps.suiteEvaluations) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'suite not found' } });
    const { datasetIds } = parsed.data;
    // A sealed dataset is the held-out test: only admins decide whether a suite runs it.
    if (request.orgContext?.role !== 'admin') {
      const current = deps.suiteRepo.listDatasetsInOrg(suite.id, organizationId);
      const kept = new Set(datasetIds);
      const before = new Set(current.map((dataset) => dataset.id));
      const sealedChange = current.some((dataset) => dataset.sealed && !kept.has(dataset.id))
        || datasetIds.some((datasetId) => !before.has(datasetId) && deps.datasets.findByIdInOrg(datasetId, organizationId)?.sealed === true);
      if (sealedChange) {
        return reply.code(403).send({ error: { code: 'DATASET_SEALED', message: 'only admins may add a sealed dataset to a suite or remove one from it' } });
      }
    }
    const change = deps.suiteRepo.setDatasetsInOrg(suite.id, datasetIds, organizationId);
    if (change.kind === 'suite-not-found') return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'suite not found' } });
    if (change.kind === 'dataset-not-found') {
      return reply.code(404).send({ error: { code: 'DATASET_NOT_FOUND', message: `dataset ${change.datasetId} not found` } });
    }
    if (change.kind === 'dataset-mismatch') {
      return reply.code(422).send({ error: { code: 'DATASET_MISMATCH', message: `dataset ${change.datasetId} belongs to a different capability than the suite` } });
    }
    return reply.send(deps.suiteEvaluations.targetOf(suite, organizationId, { admin: request.orgContext?.role === 'admin' }));
  });
  registerRouteDoc({
    method: 'put',
    path: '/api/eval-suites/:id/datasets',
    summary: 'Set the datasets of the suite\'s capability that the suite runs, in order; answers { datasets, release }. Only admins may add or remove a sealed dataset',
    tags: ['evals'],
    params: SuiteIdParamsSchema,
    body: SuiteDatasetsSchema,
  });

  app.post('/api/eval-suites/:id/evaluate', { preHandler: EXECUTORS }, async (request, reply) => {
    const parsedParams = parseParams(reply, SuiteIdParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const parsed = parseBody(reply, EvaluateSuiteSchema, request.body ?? {});
    if (!parsed.ok) return;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    if (!deps.suiteEvaluations) {
      return reply.code(503).send({ error: { code: 'EXECUTION_UNAVAILABLE', message: 'suite dataset runs are not configured' } });
    }
    const caller = { userId: actingMemberId(request), admin: request.orgContext?.role === 'admin' };
    let started;
    try {
      started = await deps.suiteEvaluations.start(parsedParams.data.id, organizationId, caller, parsed.data.releaseId);
    } catch (error) {
      if (error instanceof ReleaseEvaluationMisconfiguredError) {
        return reply.code(422).send({ error: { code: 'EVALUATION_MISCONFIGURED', message: error.message } });
      }
      const sent = sendEvalRunError(reply, error);
      if (sent) return sent;
      throw error;
    }
    if (started.kind === 'sealed') {
      return reply.code(403).send({ error: { code: 'DATASET_SEALED', message: `dataset ${started.datasetName} is sealed: only admins may run it` } });
    }
    if (started.kind !== 'started') {
      const error = SUITE_EVALUATION_ERRORS[started.kind];
      return reply.code(error.status).send({ error: { code: error.code, message: error.message } });
    }
    const log = request.log;
    const suiteId = parsedParams.data.id;
    void started.done.then(
      (outcome) => log.info({ suiteId, outcome: outcome.kind }, 'suite dataset run finished'),
      (error: unknown) => log.error({ suiteId, err: error }, 'suite dataset run failed'),
    );
    return reply.code(202).send({ suiteId, release: started.release, runs: started.runs });
  });
  registerRouteDoc({
    method: 'post',
    path: '/api/eval-suites/:id/evaluate',
    summary: 'Run the suite\'s datasets through the agent, in the background: the capability\'s current release (or releaseId, a release of it) executes every case, and the suite\'s current version grades the answers. Answers 202 with an eval run per dataset (source suite), read and cancelled under /api/eval-runs. Only admins may run a suite with a sealed dataset (403 DATASET_SEALED); 409 EVALUATION_RUNNING while the suite runs',
    tags: ['evals'],
    params: SuiteIdParamsSchema,
    body: EvaluateSuiteSchema,
  });

  /**
   * Answers a started suite run: at once with the run (202) when the caller
   * prefers `respond-async`, else once it ends, with its outcome (201),
   * without its per-trial results when they are `withheld`. A caller that
   * stops waiting leaves the run going; it reads it later.
   */
  const sendStarted = async (
    request: FastifyRequest,
    reply: FastifyReply,
    suiteId: string,
    organizationId: string,
    started: { runId: string; done: Promise<EvalSuiteRunEnd> },
    withheld = false,
  ): Promise<FastifyReply> => {
    if (prefersRespondAsync(request)) {
      // The run is recorded before it is launched, so it is there to read.
      return reply.code(202).header('location', `/api/eval-suites/${suiteId}/runs/${started.runId}`)
        .send({ run: deps.suiteRepo.findRunInOrg(started.runId, organizationId) });
    }
    const ended = await started.done;
    if (ended.kind === 'success') {
      if (!withheld) return reply.code(201).send(ended.value);
      const { results: _withheld, ...scores } = ended.value;
      return reply.code(201).send(scores);
    }
    if (ended.kind === 'stopped') {
      return reply.code(409).send({ error: { code: 'EVAL_RUN_STOPPED', message: `the suite run ended ${ended.status}`, runId: ended.runId } });
    }
    request.log.error({ runId: ended.runId, error: ended.error }, 'suite run failed');
    return reply.code(500).send({ error: { code: 'EVAL_RUN_FAILED', message: ended.error, runId: ended.runId } });
  };

  app.post('/api/eval-suites/:id/run', async (request, reply) => {
    const parsedParams = parseParams(reply, SuiteIdParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, RunSuiteSchema, request.body ?? {});
    if (!parsed.ok) return;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    if (!deps.suiteExecution) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'suite not found' } });
    let started;
    try {
      started = deps.suiteExecution.start(id, organizationId, { ...parsed.data, startedBy: actingMemberId(request) });
    } catch (error) {
      const sent = sendEvalRunError(reply, error);
      if (sent) return sent;
      throw error;
    }
    if (started.kind === 'suite-not-found') {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'suite not found' } });
    }
    if (started.kind === 'version-not-found') {
      return reply.code(404).send({ error: { code: 'NOT_VERSION', message: 'suite has no versioned graders' } });
    }
    return sendStarted(request, reply, id, organizationId, started);
  });
  registerRouteDoc({
    method: 'post',
    path: '/api/eval-suites/:id/run',
    summary: 'Grade supplied trials with the suite in the background; answers with the graded run (201) when it ends, or at once with the run (202) under Prefer: respond-async',
    tags: ['evals'],
    params: SuiteIdParamsSchema,
    body: RunSuiteSchema,
  });

  app.post('/api/eval-suites/:id/execute', { preHandler: EXECUTORS }, async (request, reply) => {
    const parsedParams = parseParams(reply, SuiteIdParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const parsed = parseBody(reply, ExecuteSuiteSchema, request.body ?? {});
    if (!parsed.ok) return;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    if (!deps.subjectRunner) {
      return reply.code(503).send({ error: { code: 'EXECUTION_UNAVAILABLE', message: 'executed suite runs are not configured' } });
    }
    const { proposalId, subject, datasetId, suiteVersionId, k } = parsed.data;
    let started;
    try {
      started = await deps.subjectRunner.start({
        suiteId: parsedParams.data.id,
        proposalId,
        subject,
        datasetId,
        startedBy: actingMemberId(request),
        ...(suiteVersionId ? { suiteVersionId } : {}),
        ...(k !== undefined ? { k } : {}),
      }, organizationId);
    } catch (error) {
      const sent = sendEvalRunError(reply, error);
      if (sent) return sent;
      throw error;
    }
    if (started.kind === 'started') {
      return sendStarted(request, reply, parsedParams.data.id, organizationId, started, trialsWithheld(request, organizationId, datasetId));
    }
    const error = SUBJECT_RUN_ERRORS[started.kind];
    return reply.code(error.status).send({ error: { code: error.code, message: error.message } });
  });
  registerRouteDoc({
    method: 'post',
    path: '/api/eval-suites/:id/execute',
    summary: 'Execute one side of a mutation proposal on a dataset\'s cases and grade the traces with the suite, in the background; answers like POST /api/eval-suites/:id/run, without the per-trial results of a sealed dataset to anyone but admins',
    tags: ['evals'],
    params: SuiteIdParamsSchema,
    body: ExecuteSuiteSchema,
  });

  app.post('/api/eval-suites/:id/runs/:runId/cancel', async (request, reply) => {
    const parsedParams = parseParams(reply, RunParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const existing = deps.suiteRepo.findRunInOrg(parsedParams.data.runId, organizationId);
    if (!existing || existing.suiteId !== parsedParams.data.id || !deps.suiteExecution) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'suite run not found' } });
    }
    try {
      const run = deps.suiteExecution.cancel(organizationId, existing.id, { userId: actingMemberId(request), admin: request.orgContext?.role === 'admin' });
      return reply.send({ run });
    } catch (error) {
      const sent = sendEvalRunError(reply, error);
      if (sent) return sent;
      throw error;
    }
  });
  registerRouteDoc({
    method: 'post',
    path: '/api/eval-suites/:id/runs/:runId/cancel',
    summary: 'Cancel a suite run that has not ended, stopping its spending; for the member who started it or an admin. A run already ended is returned as it is',
    tags: ['evals'],
    params: RunParamsSchema,
  });

  app.post('/api/eval-suites/:id/runs/:runId/resume', { preHandler: EXECUTORS }, async (request, reply) => {
    const parsedParams = parseParams(reply, RunParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const { id: suiteId, runId } = parsedParams.data;
    const existing = deps.suiteRepo.findRunInOrg(runId, organizationId);
    if (!existing || existing.suiteId !== suiteId || !deps.suiteExecution) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'suite run not found' } });
    }
    // A run that executed a manifest executes its cases left; one whose caller supplied its trials grades the ones it kept.
    const executed = existing.subjectHash !== null;
    if (executed && !deps.subjectRunner) {
      return reply.code(503).send({ error: { code: 'EXECUTION_UNAVAILABLE', message: 'executed suite runs are not configured' } });
    }
    const resumer = { userId: actingMemberId(request), admin: request.orgContext?.role === 'admin' };
    let resumed;
    try {
      resumed = executed && deps.subjectRunner
        ? await deps.subjectRunner.resume(suiteId, runId, resumer, organizationId)
        : await deps.suiteExecution.resume(organizationId, suiteId, runId, resumer);
    } catch (error) {
      const sent = sendEvalRunError(reply, error);
      if (sent) return sent;
      throw error;
    }
    if (resumed.kind === 'run-not-found') return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'suite run not found' } });
    if (resumed.kind === 'not-interrupted') {
      return reply.code(409).send({ error: { code: 'EVAL_RUN_NOT_INTERRUPTED', message: `only an interrupted run can be resumed; this one is ${resumed.run.status}` } });
    }
    if (resumed.kind === 'results-purged') return reply.code(409).send({ error: { code: 'EVAL_RUN_RESULTS_PURGED', message: resumed.reason } });
    if (resumed.kind === 'not-resumable') return reply.code(422).send({ error: { code: 'EVAL_RUN_NOT_RESUMABLE', message: resumed.reason } });
    return sendStarted(request, reply, suiteId, organizationId, resumed, trialsWithheld(request, organizationId, existing.datasetId));
  });
  registerRouteDoc({
    method: 'post',
    path: '/api/eval-suites/:id/runs/:runId/resume',
    summary: 'Resume an interrupted suite run from the trials it graded, grading only the trials left: the ones its caller supplied, kept with the run, or, for an executed run, its cases left, executed again. For the member who started it or an admin. Answers like POST /api/eval-suites/:id/run; a run whose graded trials retention deleted is refused (409 EVAL_RUN_RESULTS_PURGED) rather than graded, and charged, again',
    tags: ['evals'],
    params: RunParamsSchema,
  });

  /**
   * CI gate — standalone endpoint usable from any external CI.
   * Accepts a list of graded trials and returns pass/fail.
   */
  app.post('/api/repos/:id/eval-gate', async (request, reply) => {
    const parsedParams = parseParams(reply, SuiteIdParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, GateSchema, request.body);
    if (!parsed.ok) return;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const result = await deps.suiteExecution?.gate(id, organizationId, parsed.data.trials);
    // A gate with nothing to check cannot vouch for a change, so it fails.
    if (!result || result.suites.length === 0) {
      return reply.send({
        ok: false,
        score: 0,
        regressions: [],
        suites: [],
        note: `repository ${id} has no evaluation suites, so the gate has nothing to pass`,
      });
    }
    return reply.send(result);
  });

  app.get('/api/human-review', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    return reply.send(deps.humanReviewRepo.listOpenInOrg(organizationId));
  });

  app.post('/api/human-review/:id/decide', async (request, reply) => {
    const parsedParams = parseParams(reply, SuiteIdParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, ReviewDecisionSchema, request.body);
    if (!parsed.ok) return;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const review = deps.humanReviewRepo.decideInOrg(id, organizationId, actingMemberId(request), parsed.data.decision, parsed.data.notes ?? null);
    if (!review) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'review not found' } });
    return reply.send(review);
  });

  app.get('/api/eval-suites/:id/calibration', async (request, reply) => {
    const parsedParams = parseParams(reply, SuiteIdParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const suite = deps.suiteRepo.findByIdInOrg(parsedParams.data.id, organizationId);
    if (!suite) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'suite not found' } });
    const version = deps.suiteRepo.findVersionInOrg(suite.id, suite.currentVersion, organizationId);
    return reply.send({
      suiteId: suite.id,
      usesModelJudge: usesModelJudge(version?.graderConfig ?? []),
      kappaFloor: KAPPA_FLOOR,
      minimumLabels: MIN_CALIBRATION_LABELS,
      ...assessJudgeCalibration(deps.humanReviewRepo.labelledTrialsInOrg(suite.id, organizationId)),
      open: deps.humanReviewRepo.listOpenBlindInOrg(suite.id, organizationId),
    });
  });

  app.post('/api/eval-suites/:id/runs/:runId/label-sample', async (request, reply) => {
    const parsedParams = parseParams(reply, RunParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const parsed = parseBody(reply, LabelSampleSchema, request.body ?? {});
    if (!parsed.ok) return;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const run = deps.suiteRepo.findRunInOrg(parsedParams.data.runId, organizationId);
    if (!run || run.suiteId !== parsedParams.data.id) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'suite run not found' } });
    }
    const queued = deps.humanReviewRepo.sampleRunForLabelsInOrg(run.id, organizationId, parsed.data.count);
    if (queued === null) return reply.code(409).send({ error: { code: 'RUN_NOT_COMPLETE', message: 'only a completed run can be sampled for labels' } });
    return reply.code(201).send({ queued });
  });

  // Calibration endpoint — accepts two parallel label arrays of
  // equal length, returns Cohen's kappa and Krippendorff's alpha
  // (nominal). Used by /app/eval/calibrations UI.
  app.post('/api/eval/calibrate', async (request, reply) => {
    const parsed = parseBody(reply, CalibrationSchema, request.body);
    if (!parsed.ok) return;
    const { a, b } = parsed.data;
    return reply.send({
      n: a.length,
      cohensKappa: cohensKappa(a, b),
      krippendorffAlpha: krippendorffAlpha(a, b),
    });
  });
}
