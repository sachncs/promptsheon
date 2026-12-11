import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { CostCapExceededError } from '../hardening/cost-caps.js';
import { ElicitationFailedError, MAX_INTENT_ANSWER_CHARS, MAX_INTENT_REQUEST_CHARS } from '../agents/intent/elicitation.js';
import { PlanFailedError } from '../agents/planner/intent-planner.js';
import { PlannerUnavailableError } from '../agents/planner/errors.js';
import {
  IntentConflictError,
  IntentNotConfirmableError,
  IntentNotConfirmedError,
  IntentNotFoundError,
  type IntentService,
} from '../application/intent-service.js';
import { requireOrgMember, requireRole } from '../middleware/org-context.js';
import { registerRouteDoc } from '../openapi.js';
import { parseBody, parseParams, parseQuery } from './validate.js';

/** Most intents one list returns. */
const LIST_LIMIT_MAX = 100;
const LIST_LIMIT_DEFAULT = 50;

const IdParamsSchema = z.object({ id: z.string().uuid() });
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

/** Roles that may draft and change intents; any member may read them. */
const WRITERS = requireRole(['admin', 'editor']);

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
 * its examples, confirm it, plan its agents, and read it with its history. Everything is
 * scoped to the caller's organization; another organization's intent or
 * workspace answers 404.
 */
export function registerIntentRoutes(app: FastifyInstance, intents: IntentService): void {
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
}
