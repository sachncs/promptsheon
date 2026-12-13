import type { Manifest } from '@promptsheon/shared';
import type { EvolutionOptions, EvolutionResult } from '../agents/evolution/goal-evolver.js';
import { EvolutionCapacityError, EvolutionInProgressError } from '../agents/evolution/run-lock.js';
import type { ExecutionJob, GoalEvolutionJob } from '../repos/execution-job.js';
import type { AutonomyGovernor } from './autonomy-governor.js';
import type { GoalEvolutionHandler } from './durable-execution-service.js';
import { ExecutionWorkError, type ExecutionWorkContext } from './durable-execution-worker.js';

/** Port for evolving a manifest toward its goal. */
export interface GoalEvolver {
  evolve(manifestHash: string, manifest: Manifest, options: EvolutionOptions): Promise<EvolutionResult>;
}

/** Port for loading an organization-owned manifest. */
export interface GoalEvolutionManifestStore {
  findByHashInOrg(hash: string, organizationId: string): Manifest | null;
}

/**
 * Job error a goal evolution ends with when another evolution of the manifest
 * (a self-evolve cycle, or one started before evolutions were jobs) holds it.
 */
export const EVOLUTION_IN_PROGRESS_JOB_ERROR = 'an evolution of this manifest is already running';

/** Job error a goal evolution ends with when the server's evolution capacity is full. */
export const EVOLUTION_CAPACITY_JOB_ERROR = 'too many evolutions are running; retry later';

/** Action of the decision a cancelled goal evolution is recorded as. */
const EVOLUTION_CANCELLED_ACTION = 'goal-evolution.cancelled';

/**
 * What a cancelled evolution is recorded through: the job, read again to
 * tell a cancel from a shutdown or a time limit, who cancelled it, and the
 * decision log.
 */
export interface GoalEvolutionCancelRecord {
  jobs: {
    findJob(organizationId: string, id: string): ExecutionJob | null;
    /** Who cancelled the job, when the cancel said; null otherwise. */
    cancelledBy(organizationId: string, id: string): string | null;
  };
  decisions: Pick<AutonomyGovernor, 'recordPerson'>;
  logger: { error(data: Record<string, unknown>, message: string): void };
}

/** Runs goal-evolution jobs: one evolution of an organization's manifest per job. */
export class GoalEvolutionJobs implements GoalEvolutionHandler {
  /**
   * @param cancels - records an evolution a person cancelled as a decision of
   *   the member who started it, with what it spent; without it, nothing is recorded.
   */
  constructor(
    private readonly evolver: GoalEvolver,
    private readonly manifests: GoalEvolutionManifestStore,
    private readonly cancels?: GoalEvolutionCancelRecord,
  ) {}

  /**
   * Evolve the job's manifest and return the evolution's result. An
   * evolution cancelled through its job stops spending at once (its
   * executions, judges and reviser are all aborted), and is recorded as a
   * decision with what it spent.
   *
   * @throws ExecutionWorkError when the manifest is gone or another evolution
   *   holds it or the evolution capacity; the job then fails with
   *   {@link EVOLUTION_IN_PROGRESS_JOB_ERROR} or {@link EVOLUTION_CAPACITY_JOB_ERROR}.
   */
  async run(job: GoalEvolutionJob, context?: Pick<ExecutionWorkContext, 'signal'>): Promise<EvolutionResult> {
    const { manifestHash, maxIterations, cooldownMs, costBudget } = job.goalEvolution;
    const manifest = this.manifests.findByHashInOrg(manifestHash, job.organizationId);
    if (!manifest) throw new ExecutionWorkError('manifest not found');
    let result: EvolutionResult;
    try {
      result = await this.evolver.evolve(manifestHash, manifest, {
        maxIterations,
        cooldownMs,
        costBudget,
        organizationId: job.organizationId,
        ...(job.actorId === null ? {} : { actorId: job.actorId }),
        ...(context ? { signal: context.signal } : {}),
      });
    } catch (error) {
      if (error instanceof EvolutionInProgressError) throw new ExecutionWorkError(EVOLUTION_IN_PROGRESS_JOB_ERROR);
      if (error instanceof EvolutionCapacityError) throw new ExecutionWorkError(EVOLUTION_CAPACITY_JOB_ERROR);
      throw error;
    }
    if (context?.signal.aborted) this.recordIfCancelled(job, result);
    return result;
  }

  /**
   * Records an evolution whose job a person cancelled, as a decision of the
   * member who started it, with what it spent. An evolution queued before
   * its starter was recorded has none, and only an admin may cancel it, so
   * its cancel is recorded as that admin's decision instead, saying the
   * starter is unknown. A job stopped any other way (a shutdown, its time
   * limit) is not a cancel and records nothing here.
   */
  private recordIfCancelled(job: GoalEvolutionJob, result: EvolutionResult): void {
    const record = this.cancels;
    if (!record) return;
    try {
      if (record.jobs.findJob(job.organizationId, job.id)?.state !== 'cancelled') return;
      const cancelledBy = record.jobs.cancelledBy(job.organizationId, job.id);
      const actorId = job.actorId ?? cancelledBy;
      if (actorId === null) {
        record.logger.error({ jobId: job.id }, 'a cancelled goal evolution has neither a member who started it nor one who cancelled it; its spend is not recorded as a decision');
        return;
      }
      const spent = `${result.iterations} iteration${result.iterations === 1 ? '' : 's'}, having spent $${result.totalCost.toFixed(4)} of $${job.goalEvolution.costBudget.toFixed(4)}`;
      record.decisions.recordPerson(job.organizationId, actorId, {
        action: EVOLUTION_CANCELLED_ACTION,
        subjectKind: 'manifest',
        subjectId: job.goalEvolution.manifestHash,
        reason: job.actorId === null
          ? `the evolution, queued before its starter was recorded, was cancelled by an admin after ${spent}`
          : `the evolution was cancelled after ${spent}`,
        evidence: {
          jobId: job.id, iterations: result.iterations, costUsd: result.totalCost, budgetUsd: job.goalEvolution.costBudget, bestScore: result.bestScore,
          startedBy: job.actorId, cancelledBy,
        },
        costUsd: result.totalCost,
      });
    } catch (error) {
      record.logger.error({ err: error, jobId: job.id }, 'a cancelled goal evolution could not be recorded as a decision');
    }
  }
}
