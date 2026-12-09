import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  cohensKappa,
  krippendorffAlpha,
  validateRegexPattern,
  type GraderSpec,
} from '@promptsheon/shared';
import {
  type EvalSuiteRepo,
  type HumanReviewRepo,
} from '../repos/eval-suite.js';
import type { EvalSuiteRunStore, EvalSuiteService } from '../application/eval-suite-service.js';
import { parseBody, parseParams, parseQuery } from './validate.js';
import { registerRouteDoc } from '../openapi.js';

function actorOf(request: FastifyRequest): string {
  return request.userId ?? 'system';
}

function organizationIdOf(request: FastifyRequest): string | undefined {
  return request.orgContext?.orgId ?? request.agentOrgId;
}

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
  suiteExecution?: EvalSuiteService;
  runStore?: EvalSuiteRunStore;
}

/**
 * Registers the eval suite HTTP routes on the Fastify app. Serves `GET /api/eval-suites`, `POST
 * /api/eval-suites`, `GET /api/eval-suites/:id/runs`, `GET /api/eval-suites/:id/runs/:runId` and 6
 * more.
 */
export function registerEvalSuiteRoutes(
  app: FastifyInstance,
  deps: EvalSuiteRouteDeps,
): void {
  app.get('/api/eval-suites', async (request, reply) => {
    const parsed = parseQuery(reply, ListSuiteQuerySchema, request.query);
    if (!parsed.ok) return;
    const { capabilityId } = parsed.data;
    const organizationId = organizationIdOf(request);
    return reply.send(organizationId ? deps.suiteRepo.listInOrg(organizationId, capabilityId) : deps.suiteRepo.list(capabilityId));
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
      createdBy: actorOf(request),
      initialGraders: initial,
      notes: parsed.data.notes ?? null,
    };
    const organizationId = organizationIdOf(request);
    const out = organizationId ? deps.suiteRepo.createInOrg(input, organizationId) : deps.suiteRepo.create(input);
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
    const organizationId = organizationIdOf(request);
    const suite = organizationId
      ? deps.suiteRepo.findByIdInOrg(parsed.data.id, organizationId)
      : deps.suiteRepo.findById(parsed.data.id);
    if (!suite) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'suite not found' } });
    return reply.send({ items: organizationId ? deps.suiteRepo.listRunsInOrg(suite.id, organizationId) : deps.suiteRepo.listRuns(suite.id) });
  });
  registerRouteDoc({ method: 'get', path: '/api/eval-suites/:id/runs', summary: 'List durable runs for an evaluation suite', tags: ['evals'] });

  app.get('/api/eval-suites/:id/runs/:runId', async (request, reply) => {
    const parsed = parseParams(reply, z.object({ id: z.string().min(1).max(200), runId: z.string().uuid() }), request.params);
    if (!parsed.ok) return;
    const organizationId = organizationIdOf(request);
    const suite = organizationId
      ? deps.suiteRepo.findByIdInOrg(parsed.data.id, organizationId)
      : deps.suiteRepo.findById(parsed.data.id);
    if (!suite) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'suite not found' } });
    const run = organizationId
      ? deps.suiteRepo.findRunInOrg(parsed.data.runId, organizationId)
      : deps.suiteRepo.findRun(parsed.data.runId);
    if (!run || run.suiteId !== suite.id) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'suite run not found' } });
    return reply.send({ run, results: deps.suiteRepo.listTrialResults(run.id) });
  });
  registerRouteDoc({ method: 'get', path: '/api/eval-suites/:id/runs/:runId', summary: 'Fetch a durable suite run and trial results', tags: ['evals'] });

  app.get('/api/eval-suites/:id', async (request, reply) => {
    const parsed = parseParams(reply, SuiteIdParamsSchema, request.params);
    if (!parsed.ok) return;
    const { id } = parsed.data;
    const organizationId = organizationIdOf(request);
    const suite = organizationId ? deps.suiteRepo.findByIdInOrg(id, organizationId) : deps.suiteRepo.findById(id);
    if (!suite) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'suite not found' } });
    return reply.send({ suite, versions: deps.suiteRepo.listVersions(id) });
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/eval-suites/:id',
    summary: 'Fetch a suite and its version history',
    tags: ['evals'],
  });

  app.post('/api/eval-suites/:id/run', async (request, reply) => {
    const parsedParams = parseParams(reply, SuiteIdParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, RunSuiteSchema, request.body ?? {});
    if (!parsed.ok) return;
    const organizationId = organizationIdOf(request);
    const result = deps.suiteExecution?.run(id, organizationId, parsed.data);
    if (!result || result.kind === 'suite-not-found') {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'suite not found' } });
    }
    if (result.kind === 'version-not-found') {
      return reply.code(404).send({ error: { code: 'NOT_VERSION', message: 'suite has no versioned graders' } });
    }
    return reply.code(201).send(result.value);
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
    const organizationId = organizationIdOf(request);
    const result = deps.suiteExecution?.gate(id, organizationId, parsed.data.trials);
    if (!result || result.suites.length === 0) {
      return reply.send({
        ok: true,
        score: 1,
        regressions: [],
        suites: [],
        note: `repository ${id} has no suites; gate passes by default`,
      });
    }
    return reply.send(result);
  });

  app.get('/api/human-review', async (request, reply) => {
    const organizationId = organizationIdOf(request);
    return reply.send(organizationId ? deps.humanReviewRepo.listOpenInOrg(organizationId) : deps.humanReviewRepo.listOpen());
  });

  app.post('/api/human-review/:id/decide', async (request, reply) => {
    const parsedParams = parseParams(reply, SuiteIdParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, ReviewDecisionSchema, request.body);
    if (!parsed.ok) return;
    const organizationId = organizationIdOf(request);
    const review = organizationId
      ? deps.humanReviewRepo.decideInOrg(id, organizationId, actorOf(request), parsed.data.decision, parsed.data.notes ?? null)
      : deps.humanReviewRepo.decide(id, actorOf(request), parsed.data.decision, parsed.data.notes ?? null);
    if (!review) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'review not found' } });
    return reply.send(review);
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
