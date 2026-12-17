import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { isTerminalExecutionState, NotFoundError } from '@promptsheon/shared';
import { mayCancel } from '../application/background-eval-runs.js';
import { EVOLUTION_CAPACITY_JOB_ERROR, EVOLUTION_IN_PROGRESS_JOB_ERROR } from '../application/goal-evolution-jobs.js';
import { ExclusiveJobConflictError, type ExecutionJob, type GoalEvolutionJob, type GoalEvolutionRun } from '../repos/execution-job.js';
import type { ManifestRepo } from '../repos/manifest.js';
import { parseBody, parseParams } from './validate.js';
import { actingMemberId, requireOrganizationId, requireOrgMember, requireRole } from '../middleware/org-context.js';
import { registerRouteDoc } from '../openapi.js';
import { quotaRefusalOf, ServerStoppingError } from '../application/durable-execution-service.js';
import { sendRunRefused, sendServerStopping } from './error-handler.js';

/** Starting an evolution spends the organization's money, so it is for admins and editors. */
const SPENDERS = requireRole(['admin', 'editor']);

const EvolveSchema = z.object({
  maxIterations: z.number().int().min(1).max(20).optional().default(5),
  cooldownMs: z.number().int().min(0).max(60_000).optional().default(1000),
  // Budgets are real dollars: the default must sit far below a typical monthly cap.
  costBudget: z.number().min(0).max(100).optional().default(1),
});
const ManifestHashParamsSchema = z.object({ hash: z.string().trim().min(1).max(255) });
const EvolutionParamsSchema = ManifestHashParamsSchema.extend({ jobId: z.string().uuid() });

/** The fields of a stored evolution result the routes rely on; the rest is returned as stored. */
const EvolutionResultSchema = z.looseObject({
  passed: z.boolean(),
  manifestHash: z.string(),
  bestScore: z.number(),
  iterations: z.number(),
  totalCost: z.number(),
});

/** `Prefer` value asking to be answered once the evolution is queued, not when it ends (RFC 7240). */
const RESPOND_ASYNC = /(?:^|,)\s*respond-async\s*(?:,|;|$)/i;

/** Port for the durable queue that runs goal evolutions. */
export interface GoalEvolutionQueue {
  submitGoalEvolution(input: { organizationId: string; actorId?: string; goalEvolution: GoalEvolutionRun }): GoalEvolutionJob;
  waitForEnd(organizationId: string, id: string): Promise<ExecutionJob>;
  findJob(organizationId: string, id: string): ExecutionJob | null;
  /** The organization's newest job that held `exclusiveKey`, in any state, or null. */
  findLatestByExclusiveKey(organizationId: string, exclusiveKey: string): ExecutionJob | null;
  /**
   * Cancels the job, stopping it within about a second on whichever server
   * runs it, and keeps `cancelledBy` as who cancelled it; one already ended
   * is returned as it is.
   */
  cancelJob(organizationId: string, id: string, cancelledBy?: string): ExecutionJob;
}

/**
 * Registers the goal evolution routes:
 * - `POST /api/manifests/:hash/evolve` queues an evolution of the manifest
 *   and answers with its result when it ends. With `Prefer: respond-async` it
 *   answers 202 with the job id at once instead. One evolution of a manifest
 *   may be unfinished at a time (409).
 * - `GET /api/manifests/:hash/evolutions/:jobId` reads an evolution's state
 *   and, once it ended, its result; `.../evolutions/latest` reads the
 *   manifest's newest evolution.
 * - `POST /api/manifests/:hash/evolutions/:jobId/cancel` cancels an
 *   evolution that has not ended, for the member who started it or an admin.
 *
 * The evolution is a durable job, so it outlives the request: a caller that
 * disconnects or times out can read the result later. A cancel is written to
 * the job, so whichever server runs the evolution stops it within about a
 * second, aborting the model calls in flight.
 */
export function registerGoalEvolveRoutes(
  app: FastifyInstance,
  deps: { evolutions: GoalEvolutionQueue; manifestRepo: ManifestRepo },
) {
  app.post('/api/manifests/:hash/evolve', { preHandler: SPENDERS }, async (request, reply) => {
    const parsedParams = parseParams(reply, ManifestHashParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { hash } = parsedParams.data;
    const parsed = parseBody(reply, EvolveSchema, request.body);
    if (!parsed.ok) return;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    // Org-scoped lookup: a foreign hash must be indistinguishable from a missing one.
    if (!deps.manifestRepo.findByHashInOrg(hash, organizationId)) {
      throw new NotFoundError('manifest', hash);
    }

    let job: GoalEvolutionJob;
    try {
      job = deps.evolutions.submitGoalEvolution({
        organizationId,
        actorId: actingMemberId(request),
        goalEvolution: { manifestHash: hash, ...parsed.data },
      });
    } catch (error) {
      if (error instanceof ExclusiveJobConflictError) return sendInProgress(reply);
      // A person past their daily quota starts no evolution; one the platform starts names no person and is not counted.
      const refused = sendRunRefused(reply, error);
      if (refused) return refused;
      throw error;
    }

    const prefer = request.headers['prefer'];
    if (typeof prefer === 'string' && RESPOND_ASYNC.test(prefer)) {
      return reply.code(202).header('location', evolutionPath(hash, job.id)).send({ jobId: job.id, state: job.state });
    }
    // Not cancelled when the caller leaves: its result stays readable through
    // the GET route, and the cancel route stops it on purpose.
    let ended: ExecutionJob;
    try {
      ended = await deps.evolutions.waitForEnd(organizationId, job.id);
    } catch (error) {
      if (error instanceof ServerStoppingError) return sendServerStopping(reply, error);
      throw error;
    }
    if (ended.state === 'completed' && ended.resultJson !== null) {
      return reply.send(EvolutionResultSchema.parse(JSON.parse(ended.resultJson)));
    }
    if (ended.error === EVOLUTION_IN_PROGRESS_JOB_ERROR) return sendInProgress(reply);
    // Its budget no longer fitted its starter's quota once a worker started it: the same refusal as at submission.
    const refusal = quotaRefusalOf(ended);
    if (refusal) return sendRunRefused(reply, refusal);
    if (ended.error === EVOLUTION_CAPACITY_JOB_ERROR) {
      return reply.code(429).send({ error: { code: 'EVOLUTION_CAPACITY', message: 'Too many evolutions are running; retry later' } });
    }
    request.log.error({ jobId: ended.id, state: ended.state, error: ended.error }, 'goal evolution failed');
    return reply.code(503).send({ error: { code: 'EVOLUTION_FAILED', message: 'Goal evolution failed' } });
  });

  app.get('/api/manifests/:hash/evolutions/latest', async (request, reply) => {
    const parsedParams = parseParams(reply, ManifestHashParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { hash } = parsedParams.data;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const job = deps.evolutions.findLatestByExclusiveKey(organizationId, evolutionKey(hash));
    if (!job || job.kind !== 'goal-evolution') throw new NotFoundError('evolution', hash);
    return reply.send(viewOf(job));
  });
  registerRouteDoc({
    method: 'get',
    path: '/api/manifests/{hash}/evolutions/latest',
    summary: "The manifest's newest goal evolution, in any state: the one to follow or cancel while it runs",
    tags: ['evolution'],
    params: ManifestHashParamsSchema,
  });

  app.get('/api/manifests/:hash/evolutions/:jobId', async (request, reply) => {
    const parsedParams = parseParams(reply, EvolutionParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    return reply.send(viewOf(findEvolution(deps.evolutions, organizationId, parsedParams.data)));
  });

  app.post('/api/manifests/:hash/evolutions/:jobId/cancel', async (request, reply) => {
    const parsedParams = parseParams(reply, EvolutionParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const member = requireOrgMember(request, reply);
    if (!member) return;
    const job = findEvolution(deps.evolutions, member.orgId, parsedParams.data);
    if (isTerminalExecutionState(job.state)) return reply.send(viewOf(job));
    if (!mayCancel({ userId: member.userId, admin: member.role === 'admin' }, job.actorId)) {
      return reply.code(403).send({ error: { code: 'EVOLUTION_CANCEL_FORBIDDEN', message: 'only the member who started this evolution, or an admin, may cancel it' } });
    }
    const cancelled = deps.evolutions.cancelJob(member.orgId, job.id, member.userId);
    if (cancelled.kind !== 'goal-evolution') throw new NotFoundError('evolution', job.id);
    return reply.send(viewOf(cancelled));
  });
  registerRouteDoc({
    method: 'post',
    path: '/api/manifests/{hash}/evolutions/{jobId}/cancel',
    summary: 'Cancel a goal evolution that has not ended, stopping its spending within about a second on whichever server runs it; for the member who started it or an admin. It is recorded as a decision of the member who started it with what it spent, or, for an evolution queued before its starter was recorded (which only an admin may cancel), of the admin who cancelled it; one already ended is returned as it is',
    tags: ['evolution'],
    params: EvolutionParamsSchema,
  });
}

/**
 * The organization's evolution of the manifest.
 *
 * @throws NotFoundError when it is another organization's job, another kind of job, or another manifest's evolution.
 */
function findEvolution(queue: GoalEvolutionQueue, organizationId: string, params: { hash: string; jobId: string }): GoalEvolutionJob {
  const job = queue.findJob(organizationId, params.jobId);
  if (!job || job.kind !== 'goal-evolution' || job.goalEvolution.manifestHash !== params.hash) {
    throw new NotFoundError('evolution', params.jobId);
  }
  return job;
}

/** What the routes show of an evolution: its state, who started it, and its result once it completed. */
function viewOf(job: GoalEvolutionJob) {
  return {
    jobId: job.id,
    state: job.state,
    startedBy: job.actorId,
    createdAt: job.createdAt,
    completedAt: job.completedAt,
    result: job.state === 'completed' && job.resultJson !== null ? EvolutionResultSchema.parse(JSON.parse(job.resultJson)) : null,
    // The worker records errors through safeErrorMessage; the job route returns them the same way.
    error: job.state === 'completed' ? null : job.error,
  };
}

/** The exclusive key `DurableExecutionService.submitGoalEvolution` holds one unfinished evolution of a manifest under. */
function evolutionKey(hash: string): string {
  return `goal-evolution:${hash}`;
}

function sendInProgress(reply: FastifyReply): FastifyReply {
  return reply.code(409).send({ error: { code: 'EVOLUTION_IN_PROGRESS', message: 'An evolution is already running for this manifest' } });
}

function evolutionPath(hash: string, jobId: string): string {
  return `/api/manifests/${encodeURIComponent(hash)}/evolutions/${jobId}`;
}
