import type { EvalRun, Release } from '@promptsheon/shared';
import { describeRefusal, type AutonomyGovernor } from './autonomy-governor.js';
import { assessEvaluationHistory, noEvidenceWithinWindow, runsWithinWindow } from './release-evaluation.js';
import {
  InvalidReleaseTransitionError,
  ReleaseApprovalRequiredError,
  ReleaseNotFoundError,
  ReleasePromotionConflictError,
  type TransitionReleaseInput,
} from './release-service.js';

/** Traffic share, in percentage points, a healthy canary gains per rotation. */
export const CANARY_STEP_PERCENT = 25;

const FULL_TRAFFIC_PERCENT = 100;

/**
 * `release_transitions.actor_id` references `users.id`, and automation has no user row of its
 * own, so rotations are attributed to the seeded system actor.
 */
const SYSTEM_ACTOR_ID = 'api';

/** The decisions a rotation records, one per change it makes to a release. */
export const CANARY_ROTATION_ACTIONS = {
  /** It raised a healthy canary's share of traffic. */
  raised: 'canary-rotation.raised',
  /** It promoted a canary at full traffic, or tried to and was refused. */
  promoted: 'canary-rotation.promoted',
} as const;

/** Errors whose messages are the release gates' own refusals, safe to keep in a decision record. */
const DESCRIBED_ERRORS = [ReleaseApprovalRequiredError, InvalidReleaseTransitionError, ReleaseNotFoundError];
/** What a decision record says about an unknown failure, so internals never reach an organization's records. */
const INTERNAL_ERROR = 'internal error; see the server log';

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

/** A canary's live-traffic verdict; satisfied by `CanaryRollbackService`. */
export interface CanaryLiveVerdicts {
  liveComparison(releaseId: string, organizationId: string): { decision: string; evidence: string } | null;
}

/** Promotion entry point; `ReleaseService.transition` keeps the approval and signature gates. */
export interface CanaryPromoter {
  transition(input: TransitionReleaseInput): Release;
}

/** Audit port for traffic changes. */
export interface CanaryRotationAudit {
  /** `organizationId` is the organization the change was made in. */
  append(entry: { userId: string; action: string; resource: string; details: string; resourceKind: string; resourceId: string; organizationId: string }): void;
}

/**
 * Runs `work` in one database transaction: every write in it commits, or none does when it throws.
 * The release, audit and decision stores must share the database it opens the transaction on.
 */
export type CanaryRotationAtomically = <T>(work: () => T) => T;

/**
 * Progressive canary delivery: each rotation of a healthy canary raises its traffic share by
 * {@link CANARY_STEP_PERCENT} and promotes it once it reaches full traffic.
 *
 * Only a passing newest evaluation advances a canary. A failing one is left to the rollback
 * monitor, which owns rollback; an unevaluated or still-evaluating one waits. So does a canary
 * whose sampled live runs regressed from its stable release's (given `live`): the monitor rolls it back. A canary whose rule
 * sets a window is judged only on runs that finished within it (see {@link runsWithinWindow}),
 * and waits, saying so, when none did.
 *
 * A rotation fires on a schedule with no person in the loop, so every change it makes (a raise,
 * a promotion, or a promotion the gates refused) is recorded as a platform decision, settled with
 * its outcome. The schedule is a person's standing instruction, so rotations are not refused by
 * the organization's autonomy level, unless the organization chose to require auto-promote for
 * them; a rotation that choice refuses changes nothing and waits for the next run.
 *
 * A change and its decision record commit together, in one transaction: a change whose record
 * cannot be written is undone, so the release never serves traffic no decision accounts for, and
 * a record never claims a change that did not happen. (Recording first and settling afterwards
 * would still leave an unsettled record, or an unrecorded outcome, whenever the second write
 * failed; all three stores live in the same database, so one transaction closes the gap.)
 */
export class CanaryRotationService {
  constructor(
    private readonly releases: CanaryRotationStore,
    private readonly evaluations: CanaryRotationEvaluations,
    private readonly promoter: CanaryPromoter,
    private readonly audit: CanaryRotationAudit,
    private readonly decisions: Pick<AutonomyGovernor, 'recordPlatform' | 'permitCanaryRotation'>,
    private readonly atomically: CanaryRotationAtomically,
    /** The current time in epoch milliseconds, against which canary windows are measured. */
    private readonly now: () => number = Date.now,
    /** The canary's live-traffic verdict; without it a canary advances on its evaluations alone. */
    private readonly live?: CanaryLiveVerdicts,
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

    const windowSeconds = release.canaryWindowSeconds ?? null;
    const runs = runsWithinWindow(this.evaluations.findRunsByReleaseIdInOrg(releaseId, organizationId), windowSeconds, this.now());
    const { verdict, run } = assessEvaluationHistory(runs);
    if (verdict === 'none') {
      return { action: 'skipped', reason: windowSeconds === null ? 'no evaluation result is available' : noEvidenceWithinWindow(windowSeconds) };
    }
    if (verdict === 'pending') return { action: 'skipped', reason: 'evaluation is still running' };
    if (verdict === 'fail') return { action: 'skipped', reason: 'latest evaluation failed; rollback is left to the canary monitor' };
    const live = this.live?.liveComparison(releaseId, organizationId);
    if (live?.decision === 'regressed') return { action: 'skipped', reason: `${live.evidence}; rollback is left to the canary monitor` };
    const permit = this.decisions.permitCanaryRotation(organizationId);
    if (!permit.ok) return { action: 'skipped', reason: describeRefusal(permit.refusal) };

    const reason = `schedule ${scheduleId} rotation after passing evaluation ${run?.id ?? 'unknown'}`;
    const decided = { organizationId, releaseId, scheduleId, reason, evidence: { scheduleId, ...(run ? { evaluationRunId: run.id } : {}) } };
    const fromPercent = release.canaryPercent;
    if (fromPercent < FULL_TRAFFIC_PERCENT) {
      const toPercent = Math.min(FULL_TRAFFIC_PERCENT, fromPercent + CANARY_STEP_PERCENT);
      const raised = this.atomically(() => {
        const release = this.releases.raiseCanaryPercentInOrg(releaseId, organizationId, fromPercent, toPercent, {
          actorId: SYSTEM_ACTOR_ID,
          reason: `${reason}: canary traffic ${fromPercent}% to ${toPercent}%`,
        });
        if (!release) return false;
        this.audit.append({
          userId: SYSTEM_ACTOR_ID,
          action: 'release.canary',
          resource: 'release',
          details: JSON.stringify({ releaseId, canaryPercent: toPercent, scheduleId }),
          resourceKind: 'release',
          resourceId: releaseId,
          organizationId,
        });
        this.record(decided, CANARY_ROTATION_ACTIONS.raised, { fromPercent, toPercent }, { status: 'raised', canaryPercent: toPercent });
        return true;
      });
      if (!raised) return { action: 'skipped', reason: 'release changed while it was being rotated' };
      if (toPercent < FULL_TRAFFIC_PERCENT) return { action: 'raised', fromPercent, toPercent };
    }
    return this.promote(decided, fromPercent);
  }

  private promote(decided: RotationDecision, fromPercent: number): CanaryRotationOutcome {
    const { releaseId, organizationId, reason } = decided;
    try {
      this.atomically(() => {
        this.promoter.transition({ releaseId, organizationId, actorId: SYSTEM_ACTOR_ID, to: 'active', reason: `${reason}: canary reached full traffic` });
        this.record(decided, CANARY_ROTATION_ACTIONS.promoted, { fromPercent }, { status: 'active' });
      });
    } catch (error) {
      if (error instanceof ReleasePromotionConflictError) return { action: 'skipped', reason: 'release changed while it was being promoted' };
      // The promotion and its record were rolled back together, so the failure is recorded on its own.
      this.record(decided, CANARY_ROTATION_ACTIONS.promoted, { fromPercent }, { status: 'failed', error: describeError(error) });
      throw error;
    }
    return { action: 'promoted', fromPercent };
  }

  /** The change is already made (or refused) when it is recorded, so its decision carries its outcome from the start. */
  private record(decided: RotationDecision, action: string, evidence: Record<string, unknown>, outcome: Record<string, unknown>): void {
    this.decisions.recordPlatform(decided.organizationId, {
      actorId: `schedule:${decided.scheduleId}`,
      action,
      subjectKind: 'release',
      subjectId: decided.releaseId,
      reason: decided.reason,
      evidence: { ...decided.evidence, ...evidence, outcome },
    });
  }
}

/** What every decision of one rotation shares. */
interface RotationDecision {
  organizationId: string;
  releaseId: string;
  scheduleId: string;
  reason: string;
  evidence: Record<string, unknown>;
}

function describeError(error: unknown): string {
  return DESCRIBED_ERRORS.some((kind) => error instanceof kind) && error instanceof Error ? error.message : INTERNAL_ERROR;
}
