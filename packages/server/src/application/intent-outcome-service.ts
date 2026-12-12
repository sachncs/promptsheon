import type { IntentSpec } from '@promptsheon/shared';
import type { ExecuteOptions } from '../agents/executor/executor.js';
import type { IntentBuild } from '../repos/intent.js';
import type { AutonomyGovernor } from './autonomy-governor.js';
import { ManifestRunFailedError, type ExecutionRunOptions, type ExecutionRunResult } from './execution-service.js';
import type { Steward, StewardOutcome, StewardRunner, StewardRunTrace } from './steward.js';

/** The intent cannot deliver outcomes yet: it has no confirmed version, or that version is not built. */
export class IntentNotBuiltError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntentNotBuiltError';
  }
}

/** Dependencies of {@link IntentOutcomeService}. */
export interface IntentOutcomeDeps {
  intents: {
    get(organizationId: string, id: string): { confirmedSeq: number | null };
    versions(organizationId: string, id: string): Array<{ seq: number; spec: IntentSpec }>;
  };
  builds: { builds(organizationId: string, intentId: string): Array<IntentBuild & { current: boolean }> };
  steward: Pick<Steward, 'deliver'>;
  decisions: Pick<AutonomyGovernor, 'recordPerson'>;
}

/** An outcome, and the build of the intent that produced it. */
export interface IntentOutcome extends StewardOutcome {
  intentId: string;
  intentSeq: number;
  buildId: string;
  manifestHash: string;
}

/**
 * Delivers outcomes from the agent an intent's confirmed version was built
 * into: the Steward runs it, verifies every criterion and non-goal, and
 * revises within the intent's budget. Each outcome is recorded as a decision
 * of the person who asked for it, with what was missing when it fell short.
 */
export class IntentOutcomeService {
  constructor(private readonly deps: IntentOutcomeDeps) {}

  /**
   * @throws IntentNotFoundError when the organization has no such intent.
   * @throws IntentNotBuiltError when its confirmed version has no current build.
   */
  async deliver(organizationId: string, intentId: string, userId: string, request: { inputs: Record<string, unknown>; signal?: AbortSignal }): Promise<IntentOutcome> {
    const intent = this.deps.intents.get(organizationId, intentId);
    if (intent.confirmedSeq === null) throw new IntentNotBuiltError('the intent has no confirmed version to deliver outcomes from');
    const spec = this.deps.intents.versions(organizationId, intentId).find((version) => version.seq === intent.confirmedSeq)?.spec;
    const build = this.deps.builds.builds(organizationId, intentId).filter((candidate) => candidate.current).at(-1);
    if (!spec || !build) throw new IntentNotBuiltError(`version ${intent.confirmedSeq} of the intent is not built yet; build it first`);

    const outcome = await this.deps.steward.deliver({
      organizationId, manifestHash: build.manifestHash, inputs: request.inputs, spec, userId,
      ...(request.signal ? { signal: request.signal } : {}),
    });
    this.deps.decisions.recordPerson(organizationId, userId, {
      action: `intent.outcome.${outcome.status}`,
      subjectKind: 'intent',
      subjectId: intentId,
      reason: outcome.reason,
      evidence: {
        buildId: build.id, intentSeq: build.seq, attempts: outcome.attempts.length, costUsd: outcome.costUsd, budgetUsd: outcome.budgetUsd,
        missing: outcome.missing.map((verdict) => ({ id: verdict.id, evidence: verdict.evidence })),
        executions: outcome.attempts.map((attempt) => attempt.executionId),
      },
      costUsd: outcome.costUsd,
    });
    return { ...outcome, intentId, intentSeq: build.seq, buildId: build.id, manifestHash: build.manifestHash };
  }
}

/**
 * Runs the Steward's attempts as ordinary durable manifest runs, so an
 * intent-built agent keeps its grants, drift review, checkpoints and
 * execution records. A run that pauses (for a grant or a drift review) or
 * ends without a trace counts as a failed attempt, and is charged its whole
 * run budget, since what it spent is not returned.
 */
export function durableStewardRunner(service: { run(manifestHash: string, organizationId: string, options: ExecutionRunOptions): Promise<ExecutionRunResult> }, environment: string): StewardRunner {
  return {
    async execute(manifestHash: string, options: ExecuteOptions): Promise<StewardRunTrace> {
      const organizationId = options.organizationId;
      if (!organizationId) throw new Error('a steward run needs its organization');
      // What a run that ended without a trace spent is not returned, so it is charged its whole budget.
      const failed = (error: string, status: StewardRunTrace['status'] = 'failed'): StewardRunTrace => ({ status, totalCost: options.maxCostUsd ?? 0, error, nodeResults: {} });
      try {
        const result = await service.run(manifestHash, organizationId, {
          executionId: options.executionId, inputs: options.inputs, environment, organizationId, preview: true,
          ...(options.memory ? { memory: [...options.memory] } : {}),
          ...(options.maxCostUsd !== undefined ? { maxCostUsd: options.maxCostUsd } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        switch (result.kind) {
          case 'success': return result.trace;
          case 'paused': return failed(`paused: ${result.reason}`);
          case 'cancelled': return failed('cancelled', 'cancelled');
          default: return failed(result.kind);
        }
      } catch (error) {
        // Only a run's own failure, already made safe to show, becomes the outcome's reason; anything else is a fault.
        if (error instanceof ManifestRunFailedError) return failed(error.message);
        throw error;
      }
    },
  };
}
