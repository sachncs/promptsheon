import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { IntentSettingValuesSchema } from '@promptsheon/shared';
import { CostCapExceededError } from '../hardening/cost-caps.js';
import { ElicitationFailedError, MAX_INTENT_ANSWER_CHARS, MAX_INTENT_REQUEST_CHARS } from '../agents/intent/elicitation.js';
import { PlanFailedError, PlannerUnavailableError } from '../agents/planner/errors.js';
import {
  IntentConflictError,
  IntentNotConfirmableError,
  IntentNotConfirmedError,
  IntentNotFoundError,
  type IntentService,
} from '../application/intent-service.js';
import { DATA_CLASSES } from '../application/execution-ports.js';
import {
  BuildBlockedError,
  DEFAULT_GRANT_CALLS,
  DEFAULT_GRANT_DATA_CEILING,
  DEFAULT_GRANT_DAYS,
  GrantSelfDecisionError,
  MAX_GRANT_CALLS,
  MAX_GRANT_DAYS,
  IntentNotPlannedError,
  type IntentBuildService,
} from '../application/intent-build-service.js';
import { requireOrgMember, requireRole } from '../middleware/org-context.js';
import { IntentNotBuiltError, IntentOutcomeBusyError, IntentOutcomeCancelForbiddenError, type IntentOutcomeService } from '../application/intent-outcome-service.js';
import { ArchitectBusyError, ArchitectCancelForbiddenError, ArchitectProjectRequiredError, type ArchitectService } from '../application/architect-service.js';
import { ServerStoppingError } from '../application/durable-execution-service.js';
import { ExecutionQueueCapacityError } from '../repos/execution-job.js';
import { registerRouteDoc } from '../openapi.js';
import { sendRunRefused, sendServerStopping } from './error-handler.js';
import { UnknownSettingError } from '../application/capability-settings.js';
import { abortOnClientDisconnect } from './client-disconnect.js';
import { parseBody, parseParams, parseQuery } from './validate.js';

/** Most intents one list returns. */
const LIST_LIMIT_MAX = 100;
const LIST_LIMIT_DEFAULT = 50;

const IdParamsSchema = z.object({ id: z.string().uuid() });
/** Largest task input an outcome request may carry. */
const MAX_OUTCOME_INPUT_BYTES = 64 * 1024;
const OutcomeSchema = z.strictObject({
  inputs: z.record(z.string(), z.unknown()).refine((inputs) => JSON.stringify(inputs).length <= MAX_OUTCOME_INPUT_BYTES, `inputs must be at most ${MAX_OUTCOME_INPUT_BYTES} bytes as JSON`),
});
const ArchitectSchema = z.strictObject({
  /** Project of the intent's workspace to build into; used only when the confirmed version is not built yet. */
  projectId: z.string().uuid().optional(),
  /** Name of a new capability to build into; defaults to the intent's goal. */
  capabilityName: z.string().trim().min(1).max(200).optional(),
});
/** An intent and one of its durable jobs: an architect run or an outcome. */
const JobParamsSchema = IdParamsSchema.extend({ jobId: z.string().uuid() });
/** `Prefer` value asking to be answered once the job is queued, not when it ends (RFC 7240). */
const RESPOND_ASYNC = /(?:^|,)\s*respond-async\s*(?:,|;|$)/i;
const ExampleParamsSchema = IdParamsSchema.extend({ exampleId: z.string().trim().min(1).max(64) });
const ListQuerySchema = z.object({
  workspaceId: z.string().uuid(),
  limit: z.coerce.number().int().min(1).max(LIST_LIMIT_MAX).default(LIST_LIMIT_DEFAULT),
});
const CreateSchema = z.strictObject({
  workspaceId: z.string().uuid(),
  request: z.string().trim().min(1).max(MAX_INTENT_REQUEST_CHARS),
});
/** Every change names the version the caller saw, so a stale view cannot overwrite a newer one. */
const FromVersion = z.number().int().min(1);
const AnswerSchema = z.strictObject({
  fromSeq: FromVersion,
  answers: z.array(z.strictObject({
    assumptionId: z.string().trim().min(1).max(64),
    answer: z.string().trim().min(1).max(MAX_INTENT_ANSWER_CHARS),
  })).min(1).max(64),
});
const ReviewSchema = z.discriminatedUnion('decision', [
  z.strictObject({ fromSeq: FromVersion, decision: z.literal('accept') }),
  z.strictObject({ fromSeq: FromVersion, decision: z.literal('reject') }),
  z.strictObject({ fromSeq: FromVersion, decision: z.literal('correct'), correction: z.string().trim().min(1).max(20_000) }),
]);
const ConfirmSchema = z.strictObject({ seq: FromVersion });
const PlanSchema = z.strictObject({ seq: FromVersion });
/** Values of the settings the plan declares, by key; asked once, fixed for the version built. */
const BuildSettings = IntentSettingValuesSchema.optional();
const BuildSchema = z.union([
  z.strictObject({ seq: FromVersion, projectId: z.string().uuid(), capabilityId: z.string().uuid(), settings: BuildSettings }),
  z.strictObject({ seq: FromVersion, projectId: z.string().uuid(), capabilityName: z.string().trim().min(1).max(200), settings: BuildSettings }),
]);
const GrantParamsSchema = IdParamsSchema.extend({ grantId: z.string().uuid() });
const GrantDecisionSchema = z.strictObject({
  decision: z.enum(['granted', 'denied']),
  /** How long a grant lasts; ignored for a denial. */
  expiresInDays: z.number().int().min(1).max(MAX_GRANT_DAYS).default(DEFAULT_GRANT_DAYS),
  /** The most calls the agent may make under the grant; ignored for a denial. */
  maxCalls: z.number().int().min(1).max(MAX_GRANT_CALLS).default(DEFAULT_GRANT_CALLS),
  /** The most sensitive data the granted tool may touch; ignored for a denial. */
  dataCeiling: z.enum(DATA_CLASSES).default(DEFAULT_GRANT_DATA_CEILING),
});

/** Roles that may draft and change intents; any member may read them. */
const WRITERS = requireRole(['admin', 'editor']);
/** Roles that may grant or deny the access a build asks for. */
const GRANTERS = requireRole(['admin', 'approver']);

/** Map intent failures to the standard error shape; anything else propagates. */
function sendIntentError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof IntentNotFoundError) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: error.message } });
  if (error instanceof IntentConflictError) {
    return reply.code(409).send({ error: { code: 'INTENT_CHANGED', message: error.message, headSeq: error.headSeq } });
  }
  if (error instanceof IntentNotConfirmableError) {
    return reply.code(422).send({ error: { code: 'INTENT_NOT_CONFIRMABLE', message: error.message, gaps: error.gaps } });
  }
  if (error instanceof IntentNotConfirmedError) {
    return reply.code(409).send({ error: { code: 'INTENT_NOT_CONFIRMED', message: error.message, confirmedSeq: error.confirmedSeq } });
  }
  if (error instanceof PlanFailedError) {
    reply.log.warn({ err: error }, 'intent planning failed');
    return reply.code(422).send({ error: { code: 'PLAN_FAILED', message: error.message } });
  }
  if (error instanceof PlannerUnavailableError) {
    reply.log.error({ err: error }, 'intent planner unavailable');
    return reply.code(503).send({ error: { code: 'PLANNER_UNAVAILABLE', message: 'The planner could not reach its model; try again later.' } });
  }
  if (error instanceof IntentNotBuiltError) {
    return reply.code(409).send({ error: { code: 'INTENT_NOT_BUILT', message: error.message } });
  }
  if (error instanceof IntentNotPlannedError) {
    return reply.code(409).send({ error: { code: 'INTENT_NOT_PLANNED', message: error.message } });
  }
  if (error instanceof UnknownSettingError) {
    return reply.code(422).send({ error: { code: 'UNKNOWN_SETTING', message: error.message, keys: error.keys } });
  }
  const refused = sendRunRefused(reply, error);
  if (refused) return refused;
  if (error instanceof BuildBlockedError) {
    return reply.code(422).send({ error: { code: 'PROMPT_SECURITY_BLOCKED', message: error.message, findings: error.findings } });
  }
  if (error instanceof ArchitectBusyError) {
    return reply.code(409).send({ error: { code: 'ARCHITECT_BUSY', message: error.message } });
  }
  if (error instanceof ArchitectProjectRequiredError) {
    return reply.code(422).send({ error: { code: 'PROJECT_REQUIRED', message: error.message } });
  }
  if (error instanceof ArchitectCancelForbiddenError) {
    return reply.code(403).send({ error: { code: 'ARCHITECT_CANCEL_FORBIDDEN', message: error.message } });
  }
  if (error instanceof IntentOutcomeBusyError) {
    return reply.code(409).send({ error: { code: 'OUTCOME_BUSY', message: error.message } });
  }
  if (error instanceof IntentOutcomeCancelForbiddenError) {
    return reply.code(403).send({ error: { code: 'OUTCOME_CANCEL_FORBIDDEN', message: error.message } });
  }
  if (error instanceof ExecutionQueueCapacityError) {
    return reply.code(429).send({ error: { code: 'QUEUE_CAPACITY_EXCEEDED', message: error.message } });
  }
  if (error instanceof ServerStoppingError) return sendServerStopping(reply, error);
  if (error instanceof GrantSelfDecisionError) {
    return reply.code(403).send({ error: { code: 'SELF_DECISION', message: error.message } });
  }
  if (error instanceof ElicitationFailedError) {
    reply.log.warn({ err: error }, 'intent elicitation failed');
    return reply.code(422).send({ error: { code: 'ELICITATION_FAILED', message: error.message } });
  }
  if (error instanceof CostCapExceededError) {
    reply.log.warn({ reason: error.reason }, 'intent model call refused by the cost caps');
    return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
  }
  throw error;
}

/**
 * Intent routes: draft an intent from a request, answer its questions, review
 * its examples, confirm it, plan and build its agents (one step at a time or
 * all at once through the architect), decide the access the builds ask for,
 * and read it with its history. Everything is
 * scoped to the caller's organization; another organization's intent or
 * workspace answers 404.
 */
export function registerIntentRoutes(app: FastifyInstance, intents: IntentService, builds: IntentBuildService, outcomes?: IntentOutcomeService, architect?: ArchitectService): void {
  if (architect) {
    app.post('/api/intents/:id/architect', { preHandler: WRITERS }, async (request, reply) => {
      const member = requireOrgMember(request, reply);
      if (!member) return;
      const params = parseParams(reply, IdParamsSchema, request.params);
      if (!params.ok) return;
      const parsed = parseBody(reply, ArchitectSchema, request.body ?? {});
      if (!parsed.ok) return;
      try {
        const started = architect.start(member.orgId, params.data.id, member.userId, {
          ...(parsed.data.projectId === undefined ? {} : { projectId: parsed.data.projectId }),
          ...(parsed.data.capabilityName === undefined ? {} : { capabilityName: parsed.data.capabilityName }),
        });
        const prefer = request.headers['prefer'];
        if (typeof prefer === 'string' && RESPOND_ASYNC.test(prefer)) {
          return reply.code(202).header('location', `/api/intents/${params.data.id}/architect/${started.jobId}`).send(started);
        }
        // The run is a job: a caller that stops waiting leaves it running, and reads it later.
        const ended = await architect.waitForEnd(member.orgId, params.data.id, started.jobId);
        if (ended.report) return reply.send(ended.report);
        if (ended.state === 'cancelled') return reply.code(409).send({ error: { code: 'ARCHITECT_CANCELLED', message: 'the architect run was cancelled', jobId: ended.jobId } });
        request.log.error({ jobId: ended.jobId, state: ended.state, error: ended.error }, 'architect run failed');
        return reply.code(500).send({ error: { code: 'ARCHITECT_FAILED', message: ended.error ?? `the architect run ended ${ended.state}`, jobId: ended.jobId } });
      } catch (error) {
        return sendIntentError(reply, error);
      }
    });
    registerRouteDoc({
      method: 'post', path: '/api/intents/{id}/architect', tags: ['intents'], params: IdParamsSchema, body: ArchitectSchema,
      summary: 'Plan, build and evaluate the confirmed intent on its dev cases with no release, as a durable job; stops when the build\'s access requests wait for a person to decide. Answers with the report when the run ends, or at once with the run (202) under Prefer: respond-async',
    });

    app.get('/api/intents/:id/architect', async (request, reply) => {
      const member = requireOrgMember(request, reply);
      if (!member) return;
      const params = parseParams(reply, IdParamsSchema, request.params);
      if (!params.ok) return;
      try {
        return reply.send({ run: architect.latest(member.orgId, params.data.id) });
      } catch (error) {
        return sendIntentError(reply, error);
      }
    });
    registerRouteDoc({
      method: 'get', path: '/api/intents/{id}/architect', tags: ['intents'], params: IdParamsSchema,
      summary: 'The intent\'s newest architect run, running or ended, with its progress and report; null when it never had one',
    });

    app.get('/api/intents/:id/architect/:jobId', async (request, reply) => {
      const member = requireOrgMember(request, reply);
      if (!member) return;
      const params = parseParams(reply, JobParamsSchema, request.params);
      if (!params.ok) return;
      try {
        return reply.send(architect.find(member.orgId, params.data.id, params.data.jobId));
      } catch (error) {
        return sendIntentError(reply, error);
      }
    });
    registerRouteDoc({
      method: 'get', path: '/api/intents/{id}/architect/{jobId}', tags: ['intents'], params: JobParamsSchema,
      summary: 'One architect run of the intent: its state, progress and, once it ended, its report',
    });

    app.post('/api/intents/:id/architect/:jobId/cancel', { preHandler: WRITERS }, async (request, reply) => {
      const member = requireOrgMember(request, reply);
      if (!member) return;
      const params = parseParams(reply, JobParamsSchema, request.params);
      if (!params.ok) return;
      try {
        return reply.send(architect.cancel(member.orgId, params.data.id, params.data.jobId, { userId: member.userId, admin: member.role === 'admin' }));
      } catch (error) {
        return sendIntentError(reply, error);
      }
    });
    registerRouteDoc({
      method: 'post', path: '/api/intents/{id}/architect/{jobId}/cancel', tags: ['intents'], params: JobParamsSchema,
      summary: 'Cancel an architect run that has not ended, stopping its spending; for the person who started it or an admin',
    });
  }

  if (outcomes) {
    app.post('/api/intents/:id/outcomes', { preHandler: WRITERS }, async (request, reply) => {
      const member = requireOrgMember(request, reply);
      if (!member) return;
      const params = parseParams(reply, IdParamsSchema, request.params);
      if (!params.ok) return;
      const parsed = parseBody(reply, OutcomeSchema, request.body);
      if (!parsed.ok) return;
      try {
        const started = outcomes.start(member.orgId, params.data.id, member.userId, { inputs: parsed.data.inputs });
        const prefer = request.headers['prefer'];
        if (typeof prefer === 'string' && RESPOND_ASYNC.test(prefer)) {
          return reply.code(202).header('location', `/api/intents/${params.data.id}/outcomes/${started.jobId}`).send(started);
        }
        // A waiting caller that goes away cancels the outcome, so no attempt runs for nobody.
        const ended = await outcomes.waitForEnd(member.orgId, params.data.id, started.jobId, abortOnClientDisconnect(reply));
        if (ended.outcome) return reply.send(ended.outcome);
        if (ended.state === 'cancelled') return reply.code(409).send({ error: { code: 'OUTCOME_CANCELLED', message: 'the outcome was cancelled', jobId: ended.jobId } });
        request.log.error({ jobId: ended.jobId, state: ended.state, error: ended.error }, 'intent outcome failed');
        return reply.code(500).send({ error: { code: 'OUTCOME_FAILED', message: ended.error ?? `the outcome ended ${ended.state}`, jobId: ended.jobId } });
      } catch (error) {
        return sendIntentError(reply, error);
      }
    });
    registerRouteDoc({
      method: 'post', path: '/api/intents/{id}/outcomes', tags: ['intents'], params: IdParamsSchema, body: OutcomeSchema,
      summary: 'Deliver one outcome from the agent the confirmed intent was built into, as a durable job: run it, verify every criterion and non-goal, and revise within its budget. Answers with the outcome when it ends (leaving cancels it), or at once with the job (202) under Prefer: respond-async',
    });

    app.get('/api/intents/:id/outcomes/latest', async (request, reply) => {
      const member = requireOrgMember(request, reply);
      if (!member) return;
      const params = parseParams(reply, IdParamsSchema, request.params);
      if (!params.ok) return;
      try {
        return reply.send({ run: outcomes.latest(member.orgId, params.data.id) });
      } catch (error) {
        return sendIntentError(reply, error);
      }
    });
    registerRouteDoc({
      method: 'get', path: '/api/intents/{id}/outcomes/latest', tags: ['intents'], params: IdParamsSchema,
      summary: 'The intent\'s newest outcome, running or ended, with its progress and result; null when it never had one',
    });

    app.get('/api/intents/:id/outcomes/:jobId', async (request, reply) => {
      const member = requireOrgMember(request, reply);
      if (!member) return;
      const params = parseParams(reply, JobParamsSchema, request.params);
      if (!params.ok) return;
      try {
        return reply.send(outcomes.find(member.orgId, params.data.id, params.data.jobId));
      } catch (error) {
        return sendIntentError(reply, error);
      }
    });
    registerRouteDoc({
      method: 'get', path: '/api/intents/{id}/outcomes/{jobId}', tags: ['intents'], params: JobParamsSchema,
      summary: 'One outcome of the intent: its state, progress and, once it ended, its result',
    });

    app.post('/api/intents/:id/outcomes/:jobId/cancel', { preHandler: WRITERS }, async (request, reply) => {
      const member = requireOrgMember(request, reply);
      if (!member) return;
      const params = parseParams(reply, JobParamsSchema, request.params);
      if (!params.ok) return;
      try {
        return reply.send(outcomes.cancel(member.orgId, params.data.id, params.data.jobId, { userId: member.userId, admin: member.role === 'admin' }));
      } catch (error) {
        return sendIntentError(reply, error);
      }
    });
    registerRouteDoc({
      method: 'post', path: '/api/intents/{id}/outcomes/{jobId}/cancel', tags: ['intents'], params: JobParamsSchema,
      summary: 'Cancel an outcome that has not ended, stopping its spending; for the person who asked for it or an admin',
    });
  }

  app.get('/api/intents', async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const parsed = parseQuery(reply, ListQuerySchema, request.query);
    if (!parsed.ok) return;
    return reply.send({ items: intents.list(member.orgId, parsed.data.workspaceId, parsed.data.limit) });
  });
  registerRouteDoc({ method: 'get', path: '/api/intents', summary: 'Intents of a workspace, newest first', tags: ['intents'], query: ListQuerySchema });

  app.post('/api/intents', { preHandler: WRITERS }, async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const parsed = parseBody(reply, CreateSchema, request.body);
    if (!parsed.ok) return;
    try {
      return reply.code(201).send(await intents.create(member.orgId, parsed.data.workspaceId, member.userId, parsed.data.request));
    } catch (error) {
      return sendIntentError(reply, error);
    }
  });
  registerRouteDoc({ method: 'post', path: '/api/intents', summary: 'Draft an intent from a request, with its assumptions, questions and examples', tags: ['intents'], body: CreateSchema });

  app.get('/api/intents/:id', async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const params = parseParams(reply, IdParamsSchema, request.params);
    if (!params.ok) return;
    try {
      return reply.send(intents.get(member.orgId, params.data.id));
    } catch (error) {
      return sendIntentError(reply, error);
    }
  });
  registerRouteDoc({ method: 'get', path: '/api/intents/{id}', summary: 'An intent with its current version and what blocks confirming it', tags: ['intents'], params: IdParamsSchema });

  app.get('/api/intents/:id/versions', async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const params = parseParams(reply, IdParamsSchema, request.params);
    if (!params.ok) return;
    try {
      return reply.send({ items: intents.versions(member.orgId, params.data.id) });
    } catch (error) {
      return sendIntentError(reply, error);
    }
  });
  registerRouteDoc({ method: 'get', path: '/api/intents/{id}/versions', summary: 'Every version of an intent, oldest first', tags: ['intents'], params: IdParamsSchema });

  app.post('/api/intents/:id/answers', { preHandler: WRITERS }, async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const params = parseParams(reply, IdParamsSchema, request.params);
    if (!params.ok) return;
    const parsed = parseBody(reply, AnswerSchema, request.body);
    if (!parsed.ok) return;
    try {
      return reply.send(await intents.answer(member.orgId, params.data.id, member.userId, parsed.data.fromSeq, parsed.data.answers));
    } catch (error) {
      return sendIntentError(reply, error);
    }
  });
  registerRouteDoc({ method: 'post', path: '/api/intents/{id}/answers', summary: 'Answer an intent\'s questions', tags: ['intents'], params: IdParamsSchema, body: AnswerSchema });

  app.post('/api/intents/:id/examples/:exampleId', { preHandler: WRITERS }, async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const params = parseParams(reply, ExampleParamsSchema, request.params);
    if (!params.ok) return;
    const parsed = parseBody(reply, ReviewSchema, request.body);
    if (!parsed.ok) return;
    const { fromSeq, ...review } = parsed.data;
    try {
      return reply.send(intents.reviewExample(member.orgId, params.data.id, member.userId, fromSeq, params.data.exampleId, review));
    } catch (error) {
      return sendIntentError(reply, error);
    }
  });
  registerRouteDoc({ method: 'post', path: '/api/intents/{id}/examples/{exampleId}', summary: 'Accept, reject or correct one of an intent\'s examples', tags: ['intents'], params: ExampleParamsSchema, body: ReviewSchema });

  app.post('/api/intents/:id/confirm', { preHandler: WRITERS }, async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const params = parseParams(reply, IdParamsSchema, request.params);
    if (!params.ok) return;
    const parsed = parseBody(reply, ConfirmSchema, request.body);
    if (!parsed.ok) return;
    try {
      return reply.send(intents.confirm(member.orgId, params.data.id, parsed.data.seq));
    } catch (error) {
      return sendIntentError(reply, error);
    }
  });
  registerRouteDoc({ method: 'post', path: '/api/intents/{id}/confirm', summary: 'Confirm an intent\'s current version for building', tags: ['intents'], params: IdParamsSchema, body: ConfirmSchema });

  app.post('/api/intents/:id/plan', { preHandler: WRITERS }, async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const params = parseParams(reply, IdParamsSchema, request.params);
    if (!params.ok) return;
    const parsed = parseBody(reply, PlanSchema, request.body);
    if (!parsed.ok) return;
    try {
      return reply.send(await intents.plan(member.orgId, params.data.id, member.userId, parsed.data.seq));
    } catch (error) {
      return sendIntentError(reply, error);
    }
  });
  registerRouteDoc({ method: 'post', path: '/api/intents/{id}/plan', summary: 'Plan the agents for an intent\'s confirmed version', tags: ['intents'], params: IdParamsSchema, body: PlanSchema });

  app.get('/api/intents/:id/plan', async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const params = parseParams(reply, IdParamsSchema, request.params);
    if (!params.ok) return;
    try {
      return reply.send({ plan: intents.latestPlan(member.orgId, params.data.id) });
    } catch (error) {
      return sendIntentError(reply, error);
    }
  });
  registerRouteDoc({ method: 'get', path: '/api/intents/{id}/plan', summary: 'The newest plan of an intent, and whether it matches the confirmed version', tags: ['intents'], params: IdParamsSchema });

  app.post('/api/intents/:id/builds', { preHandler: WRITERS }, async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const params = parseParams(reply, IdParamsSchema, request.params);
    if (!params.ok) return;
    const parsed = parseBody(reply, BuildSchema, request.body);
    if (!parsed.ok) return;
    try {
      return reply.code(201).send(builds.build(member.orgId, params.data.id, member.userId, parsed.data));
    } catch (error) {
      return sendIntentError(reply, error);
    }
  });
  registerRouteDoc({ method: 'post', path: '/api/intents/{id}/builds', summary: 'Build the plan of an intent\'s confirmed version into a capability version', tags: ['intents'], params: IdParamsSchema, body: BuildSchema });

  app.get('/api/intents/:id/builds', async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const params = parseParams(reply, IdParamsSchema, request.params);
    if (!params.ok) return;
    try {
      return reply.send({ items: builds.builds(member.orgId, params.data.id) });
    } catch (error) {
      return sendIntentError(reply, error);
    }
  });
  registerRouteDoc({ method: 'get', path: '/api/intents/{id}/builds', summary: 'What was built from an intent, with its access requests and releases, and whether it is out of date', tags: ['intents'], params: IdParamsSchema });

  app.post('/api/intents/:id/grants/:grantId', { preHandler: GRANTERS }, async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const params = parseParams(reply, GrantParamsSchema, request.params);
    if (!params.ok) return;
    const parsed = parseBody(reply, GrantDecisionSchema, request.body);
    if (!parsed.ok) return;
    try {
      return reply.send({ items: builds.decideGrant(member.orgId, params.data.id, params.data.grantId, member.userId, parsed.data.decision, {
        days: parsed.data.expiresInDays, maxCalls: parsed.data.maxCalls, dataCeiling: parsed.data.dataCeiling,
      }) });
    } catch (error) {
      return sendIntentError(reply, error);
    }
  });
  registerRouteDoc({ method: 'post', path: '/api/intents/{id}/grants/{grantId}', summary: 'Grant, for a number of days (default 30) and calls (default 1000) up to a data class (default internal), or deny access a build asked for; not by the person who made the build', tags: ['intents'], params: GrantParamsSchema, body: GrantDecisionSchema });
}
