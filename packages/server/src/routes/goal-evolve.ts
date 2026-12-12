import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { NotFoundError } from '@promptsheon/shared';
import { EVOLUTION_CAPACITY_JOB_ERROR, EVOLUTION_IN_PROGRESS_JOB_ERROR } from '../application/goal-evolution-jobs.js';
import { ExclusiveJobConflictError, ExecutionQueueCapacityError, type ExecutionJob, type GoalEvolutionJob, type GoalEvolutionRun } from '../repos/execution-job.js';
import type { ManifestRepo } from '../repos/manifest.js';
import { parseBody, parseParams } from './validate.js';
import { requireOrganizationId, requireRole } from '../middleware/org-context.js';
import { ServerStoppingError } from '../application/durable-execution-service.js';
import { sendServerStopping } from './error-handler.js';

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
  submitGoalEvolution(input: { organizationId: string; goalEvolution: GoalEvolutionRun }): GoalEvolutionJob;
  waitForEnd(organizationId: string, id: string): Promise<ExecutionJob>;
  findJob(organizationId: string, id: string): ExecutionJob | null;
}

/**
 * Registers the goal evolution routes:
 * - `POST /api/manifests/:hash/evolve` queues an evolution of the manifest
 *   and answers with its result when it ends. With `Prefer: respond-async` it
 *   answers 202 with the job id at once instead. One evolution of a manifest
 *   may be unfinished at a time (409).
 * - `GET /api/manifests/:hash/evolutions/:jobId` reads an evolution's state
 *   and, once it ended, its result.
 *
 * The evolution is a durable job, so it outlives the request: a caller that
 * disconnects or times out can read the result later.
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
        goalEvolution: { manifestHash: hash, ...parsed.data },
      });
    } catch (error) {
      if (error instanceof ExclusiveJobConflictError) return sendInProgress(reply);
      if (error instanceof ExecutionQueueCapacityError) {
        return reply.code(429).send({ error: { code: 'QUEUE_CAPACITY_EXCEEDED', message: error.message } });
      }
      throw error;
    }

    const prefer = request.headers['prefer'];
    if (typeof prefer === 'string' && RESPOND_ASYNC.test(prefer)) {
      return reply.code(202).header('location', evolutionPath(hash, job.id)).send({ jobId: job.id, state: job.state });
    }
    // Not cancelled when the caller leaves: an evolution cannot stop mid-run,
    // and its result stays readable through the GET route.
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
    if (ended.error === EVOLUTION_CAPACITY_JOB_ERROR) {
      return reply.code(429).send({ error: { code: 'EVOLUTION_CAPACITY', message: 'Too many evolutions are running; retry later' } });
    }
    request.log.error({ jobId: ended.id, state: ended.state, error: ended.error }, 'goal evolution failed');
    return reply.code(503).send({ error: { code: 'EVOLUTION_FAILED', message: 'Goal evolution failed' } });
  });

  app.get('/api/manifests/:hash/evolutions/:jobId', async (request, reply) => {
    const parsedParams = parseParams(reply, EvolutionParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { hash, jobId } = parsedParams.data;
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const job = deps.evolutions.findJob(organizationId, jobId);
    // Another organization's job, another kind of job, or another manifest's evolution all read as missing.
    if (!job || job.kind !== 'goal-evolution' || job.goalEvolution.manifestHash !== hash) {
      throw new NotFoundError('evolution', jobId);
    }
    return reply.send({
      jobId: job.id,
      state: job.state,
      createdAt: job.createdAt,
      completedAt: job.completedAt,
      result: job.state === 'completed' && job.resultJson !== null ? EvolutionResultSchema.parse(JSON.parse(job.resultJson)) : null,
      // The worker records errors through safeErrorMessage; the job route returns them the same way.
      error: job.state === 'completed' ? null : job.error,
    });
  });
}

function sendInProgress(reply: FastifyReply): FastifyReply {
  return reply.code(409).send({ error: { code: 'EVOLUTION_IN_PROGRESS', message: 'An evolution is already running for this manifest' } });
}

function evolutionPath(hash: string, jobId: string): string {
  return `/api/manifests/${encodeURIComponent(hash)}/evolutions/${jobId}`;
}
