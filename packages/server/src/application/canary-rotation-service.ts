import type { EvalRun, Release } from '@promptsheon/shared';
import { assessEvaluationHistory } from './release-evaluation.js';
import { ReleasePromotionConflictError, type TransitionReleaseInput } from './release-service.js';

/** Traffic share, in percentage points, a healthy canary gains per rotation. */
export const CANARY_STEP_PERCENT = 25;

const FULL_TRAFFIC_PERCENT = 100;

/**
 * `release_transitions.actor_id` references `users.id`, and automation has no user row of its
 * own, so rotations are attributed to the seeded system actor.
 */
const SYSTEM_ACTOR_ID = 'api';

/** What one rotation did, or why it left the release alone. */
export type CanaryRotationOutcome =
  | { action: 'raised'; fromPercent: number; toPercent: number }
  | { action: 'promoted'; fromPercent: number }
  | { action: 'skipped'; reason: string };

/** Release persistence the rotation needs. */
export interface CanaryRotationStore {
  findByIdInOrg(releaseId: string, organizationId: string): Release | null;
  raiseCanaryPercentInOrg(
    id: string,
    organizationId: string,
    expectedPercent: number,
    percent: number,
    transition: { actorId: string; reason: string },
  ): Release | null;
}

/** Evaluation history the rotation judges. */
export interface CanaryRotationEvaluations {
  findRunsByReleaseIdInOrg(releaseId: string, organizationId: string): EvalRun[];
}

/** Promotion entry point; `ReleaseService.transition` keeps the approval and signature gates. */
export interface CanaryPromoter {
  transition(input: TransitionReleaseInput): Release;
}

/** Audit port for traffic changes. */
export interface CanaryRotationAudit {
  append(entry: { userId: string; action: string; resource: string; details: string; resourceKind: string; resourceId: string }): void;
}

/**
 * Progressive canary delivery: each rotation of a healthy canary raises its traffic share by
 * {@link CANARY_STEP_PERCENT} and promotes it once it reaches full traffic.
 *
 * Only a passing newest evaluation advances a canary. A failing one is left to the rollback
 * monitor, which owns rollback; an unevaluated or still-evaluating one waits.
 */
export class CanaryRotationService {
  constructor(
    private readonly releases: CanaryRotationStore,
    private readonly evaluations: CanaryRotationEvaluations,
    private readonly promoter: CanaryPromoter,
    private readonly audit: CanaryRotationAudit,
  ) {}

  /**
   * Rotate one canary.
   *
   * @throws Error when the release does not exist, or when promotion is refused by the approval or
   *   signature gate (an operator has to resolve it).
   */
  rotate(releaseId: string, organizationId: string, scheduleId: string): CanaryRotationOutcome {
    const release = this.releases.findByIdInOrg(releaseId, organizationId);
    if (!release) throw new Error(`release ${releaseId} no longer exists`);
    if (release.status !== 'canary') return { action: 'skipped', reason: `release is ${release.status}, not a canary` };

    const { verdict, run } = assessEvaluationHistory(this.evaluations.findRunsByReleaseIdInOrg(releaseId, organizationId));
    if (verdict === 'none') return { action: 'skipped', reason: 'no evaluation result is available' };
    if (verdict === 'pending') return { action: 'skipped', reason: 'evaluation is still running' };
    if (verdict === 'fail') return { action: 'skipped', reason: 'latest evaluation failed; rollback is left to the canary monitor' };

    const reason = `schedule ${scheduleId} rotation after passing evaluation ${run?.id ?? 'unknown'}`;
    const fromPercent = release.canaryPercent;
    if (fromPercent < FULL_TRAFFIC_PERCENT) {
      const toPercent = Math.min(FULL_TRAFFIC_PERCENT, fromPercent + CANARY_STEP_PERCENT);
      const raised = this.releases.raiseCanaryPercentInOrg(releaseId, organizationId, fromPercent, toPercent, {
        actorId: SYSTEM_ACTOR_ID,
        reason: `${reason}: canary traffic ${fromPercent}% to ${toPercent}%`,
      });
      if (!raised) return { action: 'skipped', reason: 'release changed while it was being rotated' };
      this.audit.append({
        userId: SYSTEM_ACTOR_ID,
        action: 'release.canary',
        resource: 'release',
        details: JSON.stringify({ releaseId, canaryPercent: toPercent, scheduleId }),
        resourceKind: 'release',
        resourceId: releaseId,
      });
      if (toPercent < FULL_TRAFFIC_PERCENT) return { action: 'raised', fromPercent, toPercent };
    }
    return this.promote(releaseId, organizationId, reason, fromPercent);
  }

  private promote(releaseId: string, organizationId: string, reason: string, fromPercent: number): CanaryRotationOutcome {
    try {
      this.promoter.transition({ releaseId, organizationId, actorId: SYSTEM_ACTOR_ID, to: 'active', reason: `${reason}: canary reached full traffic` });
    } catch (error) {
      if (error instanceof ReleasePromotionConflictError) return { action: 'skipped', reason: 'release changed while it was being promoted' };
      throw error;
    }
    return { action: 'promoted', fromPercent };
  }
}
