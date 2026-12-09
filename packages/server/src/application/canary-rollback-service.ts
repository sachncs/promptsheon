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
 * rule the promotion gate uses.
 */
export class CanaryRollbackService {
  constructor(
    private readonly releases: ReleaseRepo,
    private readonly evaluations: EvalRepo,
    private readonly audit: AuditChain,
    private readonly minimumScore = MINIMUM_RELEASE_EVALUATION_SCORE,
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
    if (verdict === 'pass' || !run) return { action: 'no_action', reason: 'evaluation is healthy', releaseId, ...(run ? { evaluationId: run.id } : {}) };

    const transition = {
      actorId: SYSTEM_ACTOR_ID,
      reason: `automatic rollback by ${actorId}: evaluation ${run.id} ${run.status} with score ${run.score}`,
    };
    const evaluationId = run.id;
    let targetReleaseId: string | undefined;
    let reason: string;
    try {
      const target = this.releases.findActivePeerInOrg(release, organizationId);
      if (target) {
        targetReleaseId = target.id;
        if (!this.releases.rollbackAtomicallyInOrg(release.id, target.id, organizationId, transition)) {
          return { action: 'no_action', reason: 'rollback transaction failed', releaseId, targetReleaseId, evaluationId };
        }
        reason = 'evaluation quality regression exceeded the configured floor';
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
        details: JSON.stringify({ releaseId, targetReleaseId, evaluationId, score: run.score }),
        resourceKind: 'release',
        resourceId: releaseId,
      });
    } catch (error) {
      reason += ` (audit append failed: ${error instanceof Error ? error.message : String(error)})`;
    }
    return { action: 'rolled_back', reason, releaseId, evaluationId, ...(targetReleaseId ? { targetReleaseId } : {}) };
  }
}
