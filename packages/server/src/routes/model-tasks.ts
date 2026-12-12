import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ExecutionQueueCapacityError, MODEL_TASKS, type ModelTaskName } from '../repos/execution-job.js';
import { ServerStoppingError } from '../application/durable-execution-service.js';
import { ModelTaskCancelForbiddenError, ModelTaskUnavailableError, type ModelTaskFailure, type ModelTaskService } from '../application/model-task-service.js';
import { actingMemberId, requireOrganizationId, requireOrgMember } from '../middleware/org-context.js';
import { registerRouteDoc } from '../openapi.js';
import { abortOnClientDisconnect } from './client-disconnect.js';
import { sendServerStopping } from './error-handler.js';
import { prefersRespondAsync } from './prefer.js';
import { parseParams, parseQuery } from './validate.js';

const JobParamsSchema = z.object({ jobId: z.string().uuid() });
const LatestQuerySchema = z.object({
  /** Comma-separated tasks; the newest of any of them is returned. */
  tasks: z.string().transform((value) => value.split(',')).pipe(z.array(z.enum(MODEL_TASKS)).min(1).max(MODEL_TASKS.length)),
});

/** Answers with a task's failure as its route always has: `{ error: { code, message, ...details } }`. */
export function sendModelTaskFailure(reply: FastifyReply, failure: ModelTaskFailure): FastifyReply {
  return reply.code(failure.status).send({ error: { code: failure.code, message: failure.message, ...failure.details } });
}

/**
 * Start `task` on `input` for the caller and answer as its route does. By
 * default the caller waits for the task and gets its result with
 * `successStatus`, or its failure; leaving cancels it. With
 * `Prefer: respond-async` the route answers 202 at once with the task, which
 * the caller follows at `/api/model-tasks/:jobId`.
 */
export async function answerModelTask(
  request: FastifyRequest,
  reply: FastifyReply,
  tasks: ModelTaskService,
  task: ModelTaskName,
  input: unknown,
  successStatus = 200,
): Promise<FastifyReply> {
  const organizationId = requireOrganizationId(request, reply);
  if (!organizationId) return reply;
  try {
    const started = tasks.start(organizationId, actingMemberId(request), task, input);
    if (prefersRespondAsync(request)) return reply.code(202).header('location', `/api/model-tasks/${started.jobId}`).send(started);
    const ended = await tasks.waitForEnd(organizationId, started.jobId, abortOnClientDisconnect(reply));
    if (ended.state === 'completed') return reply.code(successStatus).send(ended.result);
    if (ended.failure) return sendModelTaskFailure(reply, ended.failure);
    if (ended.state === 'cancelled') return reply.code(409).send({ error: { code: 'MODEL_TASK_CANCELLED', message: `the ${task} task was cancelled`, jobId: ended.jobId } });
    request.log.error({ jobId: ended.jobId, state: ended.state, error: ended.error }, 'model task failed');
    return reply.code(500).send({ error: { code: 'MODEL_TASK_FAILED', message: ended.error ?? `the ${task} task ended ${ended.state}`, jobId: ended.jobId } });
  } catch (error) {
    if (error instanceof ServerStoppingError) return sendServerStopping(reply, error);
    if (error instanceof ExecutionQueueCapacityError) return reply.code(429).send({ error: { code: 'QUEUE_CAPACITY_EXCEEDED', message: error.message } });
    if (error instanceof ModelTaskUnavailableError) return reply.code(503).send({ error: { code: 'MODEL_TASK_UNAVAILABLE', message: error.message } });
    throw error;
  }
}

/**
 * Registers the routes that follow model tasks (a curation, a compile) after
 * the request that started them: `GET /api/model-tasks/latest`, the caller's
 * newest task; `GET /api/model-tasks/:jobId`, one task with its progress and,
 * once it ended, its result or failure; `POST /api/model-tasks/:jobId/cancel`,
 * for the person who asked for it or an admin.
 */
export function registerModelTaskRoutes(app: FastifyInstance, tasks: ModelTaskService): void {
  app.get('/api/model-tasks/latest', async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const parsed = parseQuery(reply, LatestQuerySchema, request.query);
    if (!parsed.ok) return;
    return reply.send({ task: tasks.latest(member.orgId, member.userId, parsed.data.tasks) });
  });
  registerRouteDoc({
    method: 'get', path: '/api/model-tasks/latest', tags: ['model-tasks'], query: LatestQuerySchema,
    summary: 'The newest of the named model tasks the caller asked for, running or ended; null when they asked for none',
  });

  app.get('/api/model-tasks/:jobId', async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const params = parseParams(reply, JobParamsSchema, request.params);
    if (!params.ok) return;
    return reply.send(tasks.find(member.orgId, params.data.jobId, { userId: member.userId, admin: member.role === 'admin' }));
  });
  registerRouteDoc({
    method: 'get', path: '/api/model-tasks/{jobId}', tags: ['model-tasks'], params: JobParamsSchema,
    summary: 'One model task: its state, model calls and spend so far and, once it ended, its result or failure. A playground task is visible only to the member who asked for it or an admin',
  });

  app.post('/api/model-tasks/:jobId/cancel', async (request, reply) => {
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const params = parseParams(reply, JobParamsSchema, request.params);
    if (!params.ok) return;
    try {
      return reply.send(tasks.cancel(member.orgId, params.data.jobId, { userId: member.userId, admin: member.role === 'admin' }));
    } catch (error) {
      if (error instanceof ModelTaskCancelForbiddenError) return reply.code(403).send({ error: { code: 'MODEL_TASK_CANCEL_FORBIDDEN', message: error.message } });
      throw error;
    }
  });
  registerRouteDoc({
    method: 'post', path: '/api/model-tasks/{jobId}/cancel', tags: ['model-tasks'], params: JobParamsSchema,
    summary: 'Cancel a model task that has not ended, cancelling its model call in flight; for the person who asked for it or an admin',
  });
}
