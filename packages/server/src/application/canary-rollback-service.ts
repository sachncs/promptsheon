import {
  DEFAULT_REGRESSION_TEST,
  pairedRegressionTest,
  sequentialRegressionTest,
  type EvalRun,
  type Release,
  type PairedResult,
  type RegressionTestOptions,
  type SequentialResult,
} from '@promptsheon/shared';
import type { EvalRepo } from '../repos/eval.js';
import type { ReleaseRepo } from '../repos/release.js';
import type { AuditChain } from '../audit/chain.js';
import { assessEvaluationHistory, MINIMUM_RELEASE_EVALUATION_SCORE } from './release-evaluation.js';

/** Result of assessing one release for automatic rollback. */
export interface CanaryAssessment {
  action: 'no_action' | 'rolled_back';
  reason: string;
  releaseId: string;
  targetReleaseId?: string;
  evaluationId?: string;
  /** How the canary's cases compare with the release it would replace, when both were evaluated. */
  comparison?: CanaryComparison;
}

/** A canary's graded cases tested against those of the active release it would replace. */
export interface CanaryComparison {
  baselineReleaseId: string;
  /** Pass rate of the active release, smoothed for its finite sample. */
  baselinePassRate: number;
  /** Wald's sequential test over the canary's case outcomes; decides the rollback. */
  sequential: SequentialResult;
  /** Exact McNemar test over cases both releases graded; reported as evidence. */
  paired: PairedResult;
}

/**
 * `release_transitions.actor_id` references `users.id`, and automation has no
 * user row of its own, so rollbacks are attributed to the seeded system actor.
 * The real initiator is kept in the transition reason and the audit entry.
 */
const SYSTEM_ACTOR_ID = 'api';

/**
 * Applies the shared evaluation rule to canary and active releases and rolls
 * back on a regression. Judging uses {@link assessEvaluationHistory}, the same
 * rule the promotion gate uses. A canary that clears that floor is also
 * tested case by case against the active release it would replace, and
 * rolled back when the sequential test finds it regressed.
 */
export class CanaryRollbackService {
  constructor(
    private readonly releases: ReleaseRepo,
    private readonly evaluations: EvalRepo,
    private readonly audit: AuditChain,
    private readonly minimumScore = MINIMUM_RELEASE_EVALUATION_SCORE,
    private readonly regressionTest: RegressionTestOptions = DEFAULT_REGRESSION_TEST,
  ) {}

  /**
   * Assess one release and roll it back when its newest completed evaluation
   * regressed. Never throws for a rollback that fails: the failure is
   * reported as `no_action` so one bad release cannot stop a caller that is
   * sweeping many of them.
   */
  assess(releaseId: string, organizationId: string, actorId: string): CanaryAssessment {
    const release = this.releases.findByIdInOrg(releaseId, organizationId);
    if (!release) return { action: 'no_action', reason: 'release not found', releaseId };
    if (release.status !== 'canary' && release.status !== 'active') {
      return { action: 'no_action', reason: `release is ${release.status}`, releaseId };
    }
    const { verdict, run } = assessEvaluationHistory(
      this.evaluations.findRunsByReleaseIdInOrg(releaseId, organizationId),
      this.minimumScore,
    );
    if (verdict === 'none') return { action: 'no_action', reason: 'no evaluation result is available', releaseId };
    if (verdict === 'pending') return { action: 'no_action', reason: 'evaluation is still running', releaseId };
    if (!run) return { action: 'no_action', reason: 'evaluation is healthy', releaseId };
    if (verdict === 'pass') return this.compareWithActive(release, run, organizationId, actorId);
    return this.rollBack(release, run, organizationId, actorId, {
      transitionReason: `automatic rollback by ${actorId}: evaluation ${run.id} ${run.status} with score ${run.score}`,
      reason: 'evaluation quality regression exceeded the configured floor',
    });
  }

  /** Rolls a canary that cleared the floor back when its cases regressed from the active release's. */
  private compareWithActive(release: Release, run: EvalRun, organizationId: string, actorId: string): CanaryAssessment {
    const healthy: CanaryAssessment = { action: 'no_action', reason: 'evaluation is healthy', releaseId: release.id, evaluationId: run.id };
    if (release.status !== 'canary') return healthy;
    const baseline = this.releases.findActivePeerInOrg(release, organizationId);
    if (!baseline) return healthy;
    const comparison = this.compare(release.id, baseline.id, organizationId);
    if (!comparison) return healthy;
    const { sequential, paired } = comparison;
    if (sequential.decision !== 'regressed') {
      const reason = sequential.decision === 'healthy'
        ? 'evaluation is healthy and no worse than the active release'
        : 'evaluation is healthy; too few cases yet to tell it from the active release';
      return { ...healthy, reason, comparison };
    }
    const evidence = `sequential test regressed after ${sequential.observations} cases against a ${comparison.baselinePassRate.toFixed(3)} baseline`
      + ` (paired: ${paired.losses} lost, ${paired.wins} won, p=${paired.pValue.toFixed(4)})`;
    return this.rollBack(release, run, organizationId, actorId, {
      transitionReason: `automatic rollback by ${actorId}: ${evidence}`,
      reason: `canary regressed from the active release: ${evidence}`,
      comparison,
    });
  }

  /**
   * Tests the canary's newest finished case outcomes against the active
   * release's on the datasets both were evaluated on, or null when they
   * share none.
   */
  private compare(canaryId: string, baselineId: string, organizationId: string): CanaryComparison | null {
    const canaryRuns = newestFinishedRunPerDataset(this.evaluations.findRunsByReleaseIdInOrg(canaryId, organizationId));
    const baselineRuns = newestFinishedRunPerDataset(this.evaluations.findRunsByReleaseIdInOrg(baselineId, organizationId));
    const outcomes: boolean[] = [];
    const pairs: Array<{ baseline: boolean; candidate: boolean }> = [];
    let baselinePasses = 0;
    let baselineTotal = 0;
    for (const [datasetId, canaryRun] of canaryRuns) {
      const baselineRun = baselineRuns.get(datasetId);
      if (!baselineRun) continue;
      const candidate = [...this.evaluations.findResultsByRunId(canaryRun.id)].sort((a, b) => a.seq - b.seq);
      const reference = this.evaluations.findResultsByRunId(baselineRun.id);
      const referenceByCase = new Map(reference.filter((result) => result.caseId !== null).map((result) => [result.caseId, result.passed]));
      for (const result of candidate) {
        outcomes.push(result.passed);
        const baselinePassed = result.caseId === null ? undefined : referenceByCase.get(result.caseId);
        if (baselinePassed !== undefined) pairs.push({ baseline: baselinePassed, candidate: result.passed });
      }
      baselinePasses += reference.filter((result) => result.passed).length;
      baselineTotal += reference.length;
    }
    if (outcomes.length === 0 || baselineTotal === 0) return null;
    // Laplace smoothing: a baseline that passed all of a few cases is not known to be perfect.
    const baselinePassRate = (baselinePasses + 1) / (baselineTotal + 2);
    return {
      baselineReleaseId: baselineId,
      baselinePassRate,
      sequential: sequentialRegressionTest(outcomes, baselinePassRate, this.regressionTest),
      paired: pairedRegressionTest(pairs),
    };
  }

  private rollBack(
    release: Release,
    run: EvalRun,
    organizationId: string,
    actorId: string,
    why: { transitionReason: string; reason: string; comparison?: CanaryComparison },
  ): CanaryAssessment {
    const releaseId = release.id;
    const transition = { actorId: SYSTEM_ACTOR_ID, reason: why.transitionReason };
    const evaluationId = run.id;
    const comparison = why.comparison ? { comparison: why.comparison } : {};
    let targetReleaseId: string | undefined;
    let reason: string;
    try {
      const target = this.releases.findActivePeerInOrg(release, organizationId);
      if (target) {
        targetReleaseId = target.id;
        if (!this.releases.rollbackAtomicallyInOrg(release.id, target.id, organizationId, transition)) {
          return { action: 'no_action', reason: 'rollback transaction failed', releaseId, targetReleaseId, evaluationId, ...comparison };
        }
        reason = why.reason;
      } else if (release.status === 'canary') {
        // With nothing to fall back to, leaving the canary live keeps serving the regression.
        if (!this.releases.cutCanaryInOrg(release.id, organizationId, transition)) {
          return { action: 'no_action', reason: 'rollback transaction failed', releaseId, evaluationId };
        }
        reason = 'evaluation quality regression; canary cut with no active release to restore';
      } else {
        return { action: 'no_action', reason: 'regression detected but the only active release cannot be rolled back', releaseId, evaluationId };
      }
    } catch (error) {
      return { action: 'no_action', reason: `rollback failed: ${error instanceof Error ? error.message : String(error)}`, releaseId, evaluationId };
    }

    // The rollback is already committed; an audit failure must not hide it.
    try {
      this.audit.append({
        userId: actorId,
        action: 'release.auto_rollback',
        resource: 'release',
        details: JSON.stringify({ releaseId, targetReleaseId, evaluationId, score: run.score, ...comparison }),
        resourceKind: 'release',
        resourceId: releaseId,
      });
    } catch (error) {
      reason += ` (audit append failed: ${error instanceof Error ? error.message : String(error)})`;
    }
    return { action: 'rolled_back', reason, releaseId, evaluationId, ...(targetReleaseId ? { targetReleaseId } : {}), ...comparison };
  }
}

/** The newest finished release-sourced run of each dataset, the runs the promotion gate also judges. */
function newestFinishedRunPerDataset(runs: readonly EvalRun[]): Map<string, EvalRun> {
  const newest = new Map<string, EvalRun>();
  for (const run of runs) {
    if (run.source !== 'release' || run.status === 'running') continue;
    const current = newest.get(run.datasetId);
    if (!current || run.startedAt > current.startedAt) newest.set(run.datasetId, run);
  }
  return newest;
}
