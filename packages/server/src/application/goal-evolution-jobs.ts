import type { Manifest } from '@promptsheon/shared';
import type { EvolutionOptions, EvolutionResult } from '../agents/evolution/goal-evolver.js';
import { EvolutionCapacityError, EvolutionInProgressError } from '../agents/evolution/run-lock.js';
import type { GoalEvolutionJob } from '../repos/execution-job.js';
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

/** Runs goal-evolution jobs: one evolution of an organization's manifest per job. */
export class GoalEvolutionJobs implements GoalEvolutionHandler {
  constructor(
    private readonly evolver: GoalEvolver,
    private readonly manifests: GoalEvolutionManifestStore,
  ) {}

  /**
   * Evolve the job's manifest and return the evolution's result.
   *
   * @throws ExecutionWorkError when the manifest is gone or another evolution
   *   holds it or the evolution capacity; the job then fails with
   *   {@link EVOLUTION_IN_PROGRESS_JOB_ERROR} or {@link EVOLUTION_CAPACITY_JOB_ERROR}.
   */
  async run(job: GoalEvolutionJob, context?: Pick<ExecutionWorkContext, 'signal'>): Promise<EvolutionResult> {
    const { manifestHash, maxIterations, cooldownMs, costBudget } = job.goalEvolution;
    const manifest = this.manifests.findByHashInOrg(manifestHash, job.organizationId);
    if (!manifest) throw new ExecutionWorkError('manifest not found');
    try {
      return await this.evolver.evolve(manifestHash, manifest, {
        maxIterations,
        cooldownMs,
        costBudget,
        organizationId: job.organizationId,
        ...(context ? { signal: context.signal } : {}),
      });
    } catch (error) {
      if (error instanceof EvolutionInProgressError) throw new ExecutionWorkError(EVOLUTION_IN_PROGRESS_JOB_ERROR);
      if (error instanceof EvolutionCapacityError) throw new ExecutionWorkError(EVOLUTION_CAPACITY_JOB_ERROR);
      throw error;
    }
  }
}
