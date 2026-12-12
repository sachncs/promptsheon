import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Alert, Capability, EvalRun, MutationKind, MutationProposal, MutationRisk, Release } from '@promptsheon/shared';
import type { DecisionRecord } from '../repos/decisions.js';
import type { SelfEvolveCycle } from '../repos/self-evolve-cycle.js';
import { computeManifestHashFromJson } from '../repos/manifest.js';
import { describeRefusal, type AutonomousAction, type AutonomyGovernor } from './autonomy-governor.js';
import type { CanaryHealth } from './canary-rollback-service.js';
import { MutationPromotionError, type MutationPromotionResult } from './mutation-promotion-service.js';
import { assessEvaluationHistory } from './release-evaluation.js';
import {
  InvalidReleaseTransitionError,
  ReleaseApprovalRequiredError,
  ReleaseNotFoundError,
  ReleasePromotionConflictError,
  type TransitionReleaseInput,
} from './release-service.js';

/** The decisions the platform records as it carries a proposal of its own toward release. */
export const AUTO_RELEASE_ACTIONS = {
  /** It approved its own evaluated proposal and filed the candidate as a release for review. */
  approved: 'auto-release.approved',
  /** It started the reviewed release as a canary; open until the canary is promoted or rolled back. */
  canary: 'auto-release.canary',
  /** It made a canary that held up the active release. */
  promoted: 'auto-release.promoted',
} as const;

/**
 * Who the platform's approval of a proposal names, and who its releases name
 * as their creator. It is never a person's id, and it is never a vote on a
 * manifest, so it can never count toward the release approval gate.
 */
export const PLATFORM_REVIEWER = 'platform:auto-release';

/** Share of traffic a canary the platform starts receives. */
export const AUTO_CANARY_PERCENT = 10;
/** Least time a canary runs before the platform may promote it, by default. */
export const DEFAULT_MIN_SOAK_MS = 60 * 60 * 1000;
/** Fewest graded cases a canary needs, compared with the active release's, before the platform may promote it, by default. */
export const DEFAULT_MIN_SAMPLES = 20;

/** Database lease that admits one auto-release pass at a time across replicas. */
export const AUTO_RELEASE_LEASE_KEY = 'auto-release';
/** How long a pass holds the lease without renewing it; a replica that died mid-pass frees it after this. */
const LEASE_TTL_MS = 5 * 60 * 1000;

/** The only author the platform files proposals as: the goal evolver run by self-evolve cycles and the observer. */
const PLATFORM_AUTHOR_ID = 'goal-evolver';
/**
 * Changes the platform may release on its own: the ones its evolver searches.
 * A tool change only ever removes a tool the node never called. Everything
 * else (permissions, guardrails, budgets, ...) waits for a person.
 */
const AUTO_RELEASABLE_KINDS: ReadonlySet<MutationKind> = new Set<MutationKind>(['prompt', 'model', 'tool']);
/** Risks the platform may release on its own; anything higher waits for a person. */
const AUTO_RELEASABLE_RISKS: ReadonlySet<MutationRisk> = new Set<MutationRisk>(['low', 'medium']);
/** Environments a release may target. */
const ENVIRONMENTS = ['dev', 'staging', 'prod'] as const;
type ReleaseEnvironment = typeof ENVIRONMENTS[number];
/** Environment a capability evolves against when it names none, as self-evolve assumes. */
const DEFAULT_TARGET_ENVIRONMENT: ReleaseEnvironment = 'prod';
/** Newest proposing cycles of a capability looked at per pass. */
const CYCLES_PER_CAPABILITY = 20;
/** Decisions about a proposal searched for the platform's own. */
const DECISION_LOOKBACK = 50;
/**
 * `release_transitions.actor_id` references `users.id`, and automation has
 * no user row, so transitions name the seeded system actor; the decision
 * id in the reason says the platform made them.
 */
const SYSTEM_ACTOR_ID = 'api';
/** Errors whose messages are the product's own refusals, safe to keep in a decision record. */
const DESCRIBED_ERRORS = [MutationPromotionError, ReleaseApprovalRequiredError, InvalidReleaseTransitionError, ReleasePromotionConflictError, ReleaseNotFoundError];

/** What a decision record says about an unknown failure, so internals never reach an organization's records. */
const INTERNAL_ERROR = 'internal error; see the server log';

/** Structured logger the service reports through. */
export interface AutoReleaseLogger {
  info(data: Record<string, unknown>, message: string): void;
  error(data: Record<string, unknown>, message: string): void;
}

/** Collaborators of {@link AutoReleaseService}, each narrowed to what it uses. */
export interface AutoReleaseServiceDeps {
  capabilities: { listSelfEvolveEnabled(): Array<{ capability: Capability; organizationId: string }> };
  cycles: { listProposed(capabilityId: string, organizationId: string, limit: number): SelfEvolveCycle[] };
  proposals: {
    findInOrg(id: string, organizationId: string): MutationProposal | null;
    decide(input: { id: string; organizationId: string; status: 'approved'; reviewerId: string; reason: string }): MutationProposal | null;
  };
  /** The path a person's approved proposal takes to a draft release. */
  promotion: {
    validate(input: { proposalId: string; organizationId: string }): Promise<MutationProposal>;
    promote(input: { proposalId: string; organizationId: string; actorId: string; environment: ReleaseEnvironment }): Promise<MutationPromotionResult>;
  };
  releases: {
    findByIdInOrg(id: string, organizationId: string): Release | null;
    findByCapabilityIdInOrg(capabilityId: string, organizationId: string): Release[];
    findActivePeerInOrg(current: Release, organizationId: string): Release | null;
    raiseCanaryPercentInOrg(id: string, organizationId: string, expectedPercent: number, percent: number, transition: { actorId: string; reason: string }): Release | null;
    listTransitions(releaseId: string): Array<{ fromStatus: string | null; toStatus: string; createdAt: string }>;
  };
  /** The release state machine, with its approval, evaluation and signature gates. */
  releaseService: {
    transition(input: TransitionReleaseInput): Release;
    gateFailure(releaseId: string, organizationId: string): string | null;
  };
  /** The rule the canary rollback monitor judges live releases by. */
  canaryHealth: { inspect(releaseId: string, organizationId: string): CanaryHealth };
  evaluations: { findRunsByReleaseIdInOrg(releaseId: string, organizationId: string): EvalRun[] };
  alerts: { findAlertsInOrg(organizationId: string, status?: string): Alert[] };
  decisions: { list(organizationId: string, options: { subjectKind?: string; subjectId?: string; limit: number }): DecisionRecord[] };
  governor: Pick<AutonomyGovernor, 'permit' | 'recordPlatform' | 'complete'>;
  lease: {
    tryAcquire(key: string, owner: string, ttlMs: number): boolean;
    renew(key: string, owner: string, ttlMs: number): boolean;
    release(key: string, owner: string): void;
  };
  logger: AutoReleaseLogger;
  /** Least time a canary runs before promotion; {@link DEFAULT_MIN_SOAK_MS} when absent. */
  minSoakMs?: number;
  /** Fewest compared cases before promotion; {@link DEFAULT_MIN_SAMPLES} when absent. */
  minSamples?: number;
  /** Clock in epoch milliseconds; injectable for deterministic tests. */
  now?: () => number;
}

/** One thing a pass did, or why it left a proposal where it was. */
export interface AutoReleaseStep {
  organizationId: string;
  capabilityId: string;
  proposalId: string;
  releaseId?: string;
  /**
   * - `approved`: the platform approved its proposal and filed a release for review.
   * - `canary`: it started the release as a canary.
   * - `promoted`: it made the canary the active release.
   * - `waiting`: the next step is not yet allowed; `detail` says why.
   * - `closed`: it recorded how a canary it started ended (promoted elsewhere, rolled back).
   * - `failed`: the step it attempted failed; recorded, and the backoff starts.
   */
  kind: 'approved' | 'canary' | 'promoted' | 'waiting' | 'closed' | 'failed';
  detail: string;
}

/** What one pass did; `ran` is false when another replica held the lease. */
export interface AutoReleaseReport {
  ran: boolean;
  steps: AutoReleaseStep[];
}

/** Raised when the pass lost its lease to another replica; the pass stops at once. */
class LeaseLostError extends Error {
  constructor() {
    super('the auto-release lease was lost');
    this.name = 'LeaseLostError';
  }
}

/** The platform's decisions about one proposal, the newest of each kind. */
interface ProposalHistory {
  approved?: DecisionRecord;
  canary?: DecisionRecord;
  promoted?: DecisionRecord;
}

/**
 * Takes the platform's own evaluated proposals to a canary and on to the
 * active release, as far as each organization's autonomy allows.
 *
 * - At `auto-canary` it approves a proposal of its evolver whose candidate
 *   beat its source on an independent evaluation, files the candidate as a
 *   release for review, and once that release meets every release gate
 *   starts it as a {@link AUTO_CANARY_PERCENT}% canary.
 * - At `auto-promote` it also promotes a canary it started once it has run
 *   for the minimum soak, has enough graded cases, no regression and no
 *   alert, and scores at least what the active release scores.
 *
 * The platform's approval of its own proposal is recorded as the platform's
 * (reviewer {@link PLATFORM_REVIEWER}, a platform decision); it never votes
 * on a manifest. The release gates (two people approving the manifest, a
 * passing evaluation, an operator signature) are never bypassed: a release
 * that lacks one waits in review for people, and the decision says what it
 * waits for. Every action is one decision, permitted by the governor first
 * (level, kill switch, backoff, daily caps) and completed with its outcome; a
 * failure starts the backoff, and a canary the rollback monitor rolled back
 * completes its decision as failed. One replica runs a pass at a time.
 */
export class AutoReleaseService {
  private readonly now: () => number;
  private readonly minSoakMs: number;
  private readonly minSamples: number;
  /** Who holds the lease while this instance runs a pass. */
  private readonly leaseOwner = `auto-release:${randomUUID()}`;

  constructor(private readonly deps: AutoReleaseServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.minSoakMs = deps.minSoakMs ?? DEFAULT_MIN_SOAK_MS;
    this.minSamples = deps.minSamples ?? DEFAULT_MIN_SAMPLES;
    if (!(this.minSoakMs >= 0) || !Number.isInteger(this.minSamples) || this.minSamples < 1) {
      throw new RangeError('minSoakMs must be at least 0 and minSamples a positive integer');
    }
  }

  /**
   * Looks once at every proposal of every capability that opted into
   * self-evolve, in every organization, and takes each as far as its
   * organization allows. Returns at once with `ran: false` while another
   * replica runs a pass. One failing capability never blocks the rest.
   */
  async pass(): Promise<AutoReleaseReport> {
    const { lease } = this.deps;
    if (!lease.tryAcquire(AUTO_RELEASE_LEASE_KEY, this.leaseOwner, LEASE_TTL_MS)) return { ran: false, steps: [] };
    const steps: AutoReleaseStep[] = [];
    try {
      for (const { capability, organizationId } of this.deps.capabilities.listSelfEvolveEnabled()) {
        this.holdLease();
        try {
          await this.reviewCapability(capability, organizationId, steps);
        } catch (error) {
          if (error instanceof LeaseLostError) throw error;
          this.deps.logger.error({ err: error, organizationId, capabilityId: capability.id }, 'auto-release could not review a capability');
        }
      }
    } catch (error) {
      if (!(error instanceof LeaseLostError)) throw error;
      this.deps.logger.error({}, 'auto-release pass stopped: another replica took its lease');
    } finally {
      lease.release(AUTO_RELEASE_LEASE_KEY, this.leaseOwner);
    }
    return { ran: true, steps };
  }

  /** Renews the lease before an action, so two replicas never act on the same proposal. */
  private holdLease(): void {
    if (!this.deps.lease.renew(AUTO_RELEASE_LEASE_KEY, this.leaseOwner, LEASE_TTL_MS)) throw new LeaseLostError();
  }

  private async reviewCapability(capability: Capability, organizationId: string, steps: AutoReleaseStep[]): Promise<void> {
    const environment = targetEnvironment(capability);
    if (!environment) return;
    for (const cycle of this.deps.cycles.listProposed(capability.id, organizationId, CYCLES_PER_CAPABILITY)) {
      if (cycle.proposalId === null) continue;
      const proposal = this.deps.proposals.findInOrg(cycle.proposalId, organizationId);
      if (!proposal || !isPlatformAuthored(proposal, cycle, capability)) continue;
      const step = await this.advance({ capability, organizationId, environment, proposal });
      if (step) steps.push(step);
    }
  }

  /** Takes one proposal one step further, if anything is due. */
  private async advance(target: Target): Promise<AutoReleaseStep | null> {
    const history = this.history(target.organizationId, target.proposal.id);
    const { approved } = history;
    if (!approved) return this.approve(target);
    if (outcomeOf(approved) === undefined) return this.resumeApproval(target, approved);
    if (outcomeOf(approved)?.['status'] === 'failed') return null;

    const proposal = this.deps.proposals.findInOrg(target.proposal.id, target.organizationId);
    const releaseId = proposal?.promotedReleaseId;
    if (!proposal || !releaseId) return null;
    const release = this.deps.releases.findByIdInOrg(releaseId, target.organizationId);
    if (!release) return null;

    const { canary } = history;
    if (!canary) return this.startCanary(target, release);
    if (outcomeOf(canary) !== undefined) return null;
    return this.followCanary(target, release, canary, history.promoted);
  }

  /** Approves an eligible proposal as the platform and files its candidate as a release for review. */
  private async approve(target: Target): Promise<AutoReleaseStep | null> {
    const { proposal, organizationId, capability, environment } = target;
    if (proposal.status !== 'proposed' && proposal.status !== 'validated') return null;
    if (proposal.promotedReleaseId !== null) return null;
    // Most proposals are not the platform's to release; those are left without a word.
    if (this.ineligibility(target) !== null) return null;
    if (this.releaseInFlight(capability.id, organizationId, environment)) {
      return this.step(target, 'waiting', 'another release of this capability is already on its way to the environment');
    }
    const refused = this.refusal(organizationId, 'canary');
    if (refused) return this.step(target, 'waiting', refused);

    this.holdLease();
    const decision = this.deps.governor.recordPlatform(organizationId, {
      actorId: 'auto-release', action: AUTO_RELEASE_ACTIONS.approved, subjectKind: 'mutation-proposal', subjectId: proposal.id,
      reason: `its candidate beat its source on an independent evaluation (${proposal.candidateScore} over ${proposal.baselineScore})`,
      evidence: {
        capabilityId: capability.id, environment, candidateHash: proposal.candidateHash, evaluationRunId: proposal.evaluationRunId,
        baselineRunId: proposal.baselineRunId, candidateScore: proposal.candidateScore, baselineScore: proposal.baselineScore,
        mutationKind: proposal.mutationKind, risk: proposal.risk,
      },
    });
    return this.fileRelease(target, decision);
  }

  /** Finishes an approval a previous pass recorded but did not complete, such as one cut short by a restart. */
  private async resumeApproval(target: Target, decision: DecisionRecord): Promise<AutoReleaseStep | null> {
    // An approval in progress is finished only while the platform may still act at all.
    const stopped = this.stopped(target.organizationId, 'canary');
    if (stopped) return this.step(target, 'waiting', stopped);
    this.holdLease();
    return this.fileRelease(target, decision);
  }

  /**
   * Validates and approves the proposal as the platform, materialises its
   * candidate as a draft release and puts it up for review; idempotent, so a
   * pass cut short can be finished by the next one.
   */
  private async fileRelease(target: Target, decision: DecisionRecord): Promise<AutoReleaseStep> {
    const { organizationId, environment } = target;
    const proposalId = target.proposal.id;
    try {
      let proposal = this.deps.proposals.findInOrg(proposalId, organizationId);
      if (proposal?.status === 'proposed') proposal = await this.deps.promotion.validate({ proposalId, organizationId });
      if (proposal?.status === 'validated') {
        proposal = this.deps.proposals.decide({
          id: proposalId, organizationId, status: 'approved', reviewerId: PLATFORM_REVIEWER,
          reason: `approved by the platform within the organization's autonomy (decision ${decision.id})`,
        });
      }
      // A person who decided the proposal meanwhile has the last word.
      if (proposal?.status !== 'approved' || proposal.reviewedBy !== PLATFORM_REVIEWER) {
        throw new MutationPromotionError('the proposal was decided by someone else before the platform could approve it');
      }
      let { release } = await this.deps.promotion.promote({ proposalId, organizationId, actorId: PLATFORM_REVIEWER, environment });
      if (release.status === 'draft') release = this.transition(release.id, organizationId, 'review', decision);
      const waitingFor = this.deps.releaseService.gateFailure(release.id, organizationId);
      this.complete(organizationId, decision, true, { status: waitingFor ? 'awaiting-people' : 'ready-for-canary', releaseId: release.id, ...(waitingFor ? { waitingFor } : {}) });
      return this.step(target, 'approved', waitingFor ? `release ${release.id} is in review, waiting for: ${waitingFor}` : `release ${release.id} is ready for a canary`, release.id);
    } catch (error) {
      return this.fail(target, decision, error);
    }
  }

  /** Starts a reviewed release as a canary once every release gate is met and nothing else is canarying. */
  private startCanary(target: Target, release: Release): AutoReleaseStep | null {
    const { organizationId } = target;
    if (release.status !== 'review' && release.status !== 'approved') return null;
    if (this.otherCanary(release, organizationId)) return this.step(target, 'waiting', 'another canary of this capability is running', release.id);
    // The gates are the people's: the platform only ever waits for them.
    const waitingFor = this.deps.releaseService.gateFailure(release.id, organizationId);
    if (waitingFor) return this.step(target, 'waiting', `release ${release.id} waits for: ${waitingFor}`, release.id);
    const refused = this.refusal(organizationId, 'canary');
    if (refused) return this.step(target, 'waiting', refused, release.id);

    this.holdLease();
    const decision = this.deps.governor.recordPlatform(organizationId, {
      actorId: 'auto-release', action: AUTO_RELEASE_ACTIONS.canary, subjectKind: 'mutation-proposal', subjectId: target.proposal.id,
      reason: `its release met every release gate; started as a ${AUTO_CANARY_PERCENT}% canary`,
      evidence: { releaseId: release.id, environment: release.environment, canaryPercent: AUTO_CANARY_PERCENT },
    });
    return this.driveToCanary(target, release, decision);
  }

  /** Moves the release on to `canary` at {@link AUTO_CANARY_PERCENT}%; the decision stays open while it runs. */
  private driveToCanary(target: Target, release: Release, decision: DecisionRecord): AutoReleaseStep {
    const { organizationId } = target;
    try {
      let current = release;
      if (current.status === 'review') current = this.transition(current.id, organizationId, 'approved', decision);
      if (current.status === 'approved') {
        current = this.transition(current.id, organizationId, 'canary', decision);
        if (current.canaryPercent !== AUTO_CANARY_PERCENT) {
          this.deps.releases.raiseCanaryPercentInOrg(current.id, organizationId, current.canaryPercent, AUTO_CANARY_PERCENT, {
            actorId: SYSTEM_ACTOR_ID, reason: `platform auto-release (decision ${decision.id}): canary traffic ${AUTO_CANARY_PERCENT}%`,
          });
        }
      }
      if (current.status !== 'canary') throw new InvalidReleaseTransitionError(current.status, 'canary');
      return this.step(target, 'canary', `release ${current.id} is a ${AUTO_CANARY_PERCENT}% canary`, current.id);
    } catch (error) {
      return this.fail(target, decision, error, release.id);
    }
  }

  /** Follows a canary the platform started: finish starting it, close it out, or promote it. */
  private followCanary(target: Target, release: Release, canary: DecisionRecord, promoted: DecisionRecord | undefined): AutoReleaseStep | null {
    const { organizationId } = target;
    switch (release.status) {
      case 'review':
      case 'approved': {
        const stopped = this.stopped(organizationId, 'canary');
        if (stopped) return this.step(target, 'waiting', stopped, release.id);
        this.holdLease();
        return this.driveToCanary(target, release, canary);
      }
      case 'rolled_back':
        // The rollback monitor judged the canary a regression: the platform's action failed.
        this.complete(organizationId, canary, false, { status: 'rolled-back', releaseId: release.id });
        return this.step(target, 'closed', `release ${release.id} was rolled back; backing off`, release.id);
      case 'active':
        this.complete(organizationId, canary, true, { status: 'active', releaseId: release.id, promotedBy: promoted ? 'platform' : 'person' });
        if (promoted && outcomeOf(promoted) === undefined) this.complete(organizationId, promoted, true, { status: 'active', releaseId: release.id });
        return this.step(target, 'closed', `release ${release.id} is active`, release.id);
      case 'draft':
        // A person sent it back; the canary the platform meant to start will not happen.
        this.complete(organizationId, canary, false, { status: 'withdrawn', releaseId: release.id });
        return this.step(target, 'closed', `release ${release.id} was sent back to draft by a person`, release.id);
      case 'canary':
        return this.promote(target, release, canary, promoted);
    }
  }

  /** Promotes a canary that held up, when the organization allows it. */
  private promote(target: Target, release: Release, canary: DecisionRecord, previous: DecisionRecord | undefined): AutoReleaseStep {
    const { organizationId } = target;
    const notReady = this.promotionBlocker(release, canary, organizationId);
    if (notReady) return this.step(target, 'waiting', notReady, release.id);
    const waitingFor = this.deps.releaseService.gateFailure(release.id, organizationId);
    if (waitingFor) return this.step(target, 'waiting', `release ${release.id} waits for: ${waitingFor}`, release.id);

    // A promotion a previous pass recorded but did not finish is finished under its own decision.
    const resuming = previous !== undefined && outcomeOf(previous) === undefined;
    const refused = resuming ? this.stopped(organizationId, 'promote') : this.refusal(organizationId, 'promote');
    if (refused) return this.step(target, 'waiting', refused, release.id);

    this.holdLease();
    const decision = resuming ? previous : this.deps.governor.recordPlatform(organizationId, {
      actorId: 'auto-release', action: AUTO_RELEASE_ACTIONS.promoted, subjectKind: 'mutation-proposal', subjectId: target.proposal.id,
      reason: 'its canary held up the active release for the whole soak',
      evidence: { releaseId: release.id, canaryDecisionId: canary.id },
    });
    try {
      this.transition(release.id, organizationId, 'active', decision);
    } catch (error) {
      return this.fail(target, decision, error, release.id);
    }
    this.complete(organizationId, decision, true, { status: 'active', releaseId: release.id });
    this.complete(organizationId, canary, true, { status: 'active', releaseId: release.id, promotedBy: 'platform' });
    return this.step(target, 'promoted', `release ${release.id} is the active release`, release.id);
  }

  /**
   * Why a canary may not be promoted yet, or null: it must have run for the
   * minimum soak with no alert raised since it started (or naming it), and
   * the rollback monitor's rule must find it healthy against the active
   * release on enough graded cases, scoring at least what that release scores.
   */
  private promotionBlocker(release: Release, canary: DecisionRecord, organizationId: string): string | null {
    const startedAt = this.canaryStartedAt(release, canary);
    const soaked = this.now() - startedAt;
    if (soaked < this.minSoakMs) return `the canary has run ${Math.floor(soaked / 60_000)} of ${Math.ceil(this.minSoakMs / 60_000)} minutes`;
    const alert = this.deps.alerts.findAlertsInOrg(organizationId, 'active')
      .find((candidate) => Date.parse(candidate.triggeredAt) >= startedAt || (candidate.details ?? '').includes(release.id));
    if (alert) return `alert ${alert.id} (${alert.ruleName}) is active`;

    const health = this.deps.canaryHealth.inspect(release.id, organizationId);
    if (health.status !== 'healthy') return health.status === 'unknown' ? `canary health is unknown: ${health.reason}` : `the canary is ${health.status}`;
    if (!health.comparison) return 'the canary has not been compared with an active release';
    const { samples } = health.comparison;
    if (samples < this.minSamples) return `the canary has ${samples} of ${this.minSamples} compared cases`;
    const peer = this.deps.releases.findActivePeerInOrg(release, organizationId);
    if (!peer || peer.id !== health.comparison.baselineReleaseId) return 'the active release changed since the canary was compared with it';
    const activeScore = assessEvaluationHistory(this.deps.evaluations.findRunsByReleaseIdInOrg(peer.id, organizationId)).run?.score;
    if (activeScore === undefined) return 'the active release has no evaluation to compare with';
    if (health.run.score < activeScore) return `the canary scores ${health.run.score} against the active release's ${activeScore}`;
    return null;
  }

  /** When the release became a canary, by its recorded transition; the decision's time if none is recorded. */
  private canaryStartedAt(release: Release, canary: DecisionRecord): number {
    const entered = this.deps.releases.listTransitions(release.id)
      .filter((transition) => transition.toStatus === 'canary' && transition.fromStatus !== 'canary')
      .map((transition) => Date.parse(transition.createdAt))
      .filter((time) => Number.isFinite(time));
    return entered.length > 0 ? Math.max(...entered) : Date.parse(canary.createdAt);
  }

  /** Why the proposal is not the platform's to release, or null when it is. */
  private ineligibility(target: Target): string | null {
    const { proposal, capability, organizationId, environment } = target;
    if (!proposal.candidateHash) return 'it has no candidate';
    if (!AUTO_RELEASABLE_KINDS.has(proposal.mutationKind)) return `${proposal.mutationKind} changes need a person`;
    if (!AUTO_RELEASABLE_RISKS.has(proposal.risk)) return `${proposal.risk}-risk changes need a person`;
    // Evidence the proposer could not write itself: suite runs the product executed on both manifests.
    if (proposal.evaluationStatus !== 'passed' || !proposal.evaluationRunId || !proposal.baselineRunId) return 'it has no independent evaluation';
    if (proposal.candidateScore === null || proposal.baselineScore === null || !(proposal.candidateScore > proposal.baselineScore)) {
      return 'its candidate did not beat its source';
    }
    const reported = selfReportedHoldout(proposal);
    if (reported && !(reported.candidate > reported.baseline)) return 'its candidate did not beat its source on held-out cases';
    // The candidate is its source plus the change, so it may only replace that very source.
    const active = this.deps.releases.findByCapabilityIdInOrg(capability.id, organizationId)
      .filter((release) => release.status === 'active' && release.environment === environment);
    if (!active.some((release) => manifestHashOf(release) === proposal.sourceHash)) return 'its source is no longer the active release';
    return null;
  }

  /** Whether a release of the capability is a canary, or one the platform filed is still on its way. */
  private releaseInFlight(capabilityId: string, organizationId: string, environment: ReleaseEnvironment): boolean {
    return this.deps.releases.findByCapabilityIdInOrg(capabilityId, organizationId).some((release) =>
      release.environment === environment
      && (release.status === 'canary' || (release.createdBy === PLATFORM_REVIEWER && (release.status === 'review' || release.status === 'approved'))));
  }

  private otherCanary(release: Release, organizationId: string): boolean {
    return this.deps.releases.findByCapabilityIdInOrg(release.capabilityId, organizationId)
      .some((other) => other.id !== release.id && other.environment === release.environment && other.status === 'canary');
  }

  /** Why the governor does not permit `action` now, or null when it does. */
  private refusal(organizationId: string, action: AutonomousAction): string | null {
    const permit = this.deps.governor.permit(organizationId, action);
    return permit.ok ? null : describeRefusal(permit.refusal);
  }

  /**
   * Why an action already permitted and recorded may not be finished now:
   * only the kill switch and a lowered level stop it. Its decision already
   * counts toward the caps, and a backoff begun since is not its doing.
   */
  private stopped(organizationId: string, action: AutonomousAction): string | null {
    const permit = this.deps.governor.permit(organizationId, action);
    if (permit.ok) return null;
    return permit.refusal.kind === 'halted' || permit.refusal.kind === 'level' ? describeRefusal(permit.refusal) : null;
  }

  private transition(releaseId: string, organizationId: string, to: 'review' | 'approved' | 'canary' | 'active', decision: DecisionRecord): Release {
    return this.deps.releaseService.transition({
      releaseId, organizationId, actorId: SYSTEM_ACTOR_ID, to, reason: `platform auto-release (decision ${decision.id})`,
    });
  }

  /** The platform's newest decision of each auto-release kind about a proposal. */
  private history(organizationId: string, proposalId: string): ProposalHistory {
    const history: ProposalHistory = {};
    for (const decision of this.deps.decisions.list(organizationId, { subjectKind: 'mutation-proposal', subjectId: proposalId, limit: DECISION_LOOKBACK })) {
      if (decision.actorKind !== 'platform') continue;
      if (decision.action === AUTO_RELEASE_ACTIONS.approved) history.approved ??= decision;
      else if (decision.action === AUTO_RELEASE_ACTIONS.canary) history.canary ??= decision;
      else if (decision.action === AUTO_RELEASE_ACTIONS.promoted) history.promoted ??= decision;
    }
    return history;
  }

  /** Completes a decision as failed, so the governor backs off, and reports the step. */
  private fail(target: Target, decision: DecisionRecord, error: unknown, releaseId?: string): AutoReleaseStep {
    const reason = describeError(error);
    if (reason === INTERNAL_ERROR) this.deps.logger.error({ err: error, organizationId: target.organizationId, proposalId: target.proposal.id, decisionId: decision.id }, 'auto-release step failed');
    this.complete(target.organizationId, decision, false, { status: 'failed', error: reason, ...(releaseId ? { releaseId } : {}) });
    return this.step(target, 'failed', reason, releaseId);
  }

  private complete(organizationId: string, decision: DecisionRecord, succeeded: boolean, outcome: Record<string, unknown>): void {
    this.deps.governor.complete(organizationId, decision.id, { succeeded, costUsd: 0, outcome });
  }

  private step(target: Target, kind: AutoReleaseStep['kind'], detail: string, releaseId?: string): AutoReleaseStep {
    const step: AutoReleaseStep = {
      organizationId: target.organizationId, capabilityId: target.capability.id, proposalId: target.proposal.id, kind, detail,
      ...(releaseId ? { releaseId } : {}),
    };
    if (kind !== 'waiting') this.deps.logger.info({ ...step }, 'auto-release step');
    return step;
  }
}

/** A proposal of the platform's, in the capability and organization it belongs to. */
interface Target {
  capability: Capability;
  organizationId: string;
  environment: ReleaseEnvironment;
  proposal: MutationProposal;
}

function describeError(error: unknown): string {
  return DESCRIBED_ERRORS.some((kind) => error instanceof kind) && error instanceof Error ? error.message : INTERNAL_ERROR;
}

/**
 * Whether the proposal is the platform's own: filed by its evolver, and the
 * very proposal a self-evolve cycle of this capability recorded, for the
 * same candidate. A proposal a person files is always `human`-authored and
 * is never linked to a cycle.
 */
function isPlatformAuthored(proposal: MutationProposal, cycle: SelfEvolveCycle, capability: Capability): boolean {
  return proposal.authorType === 'system'
    && proposal.authorId === PLATFORM_AUTHOR_ID
    && cycle.proposalId === proposal.id
    && cycle.capabilityId === capability.id
    && cycle.organizationId === proposal.organizationId
    && proposal.candidateHash !== null
    && cycle.candidateHash === proposal.candidateHash;
}

/** The evolver's own held-out scores, as the goal evolver files them with a proposal. */
const SelfReportedHoldoutSchema = z.object({
  evaluation: z.object({ baselineHoldoutScore: z.number(), candidateHoldoutScore: z.number() }),
});

/** The evolver's own held-out scores, when it recorded both; context only, never sufficient evidence. */
function selfReportedHoldout(proposal: MutationProposal): { baseline: number; candidate: number } | null {
  const parsed = SelfReportedHoldoutSchema.safeParse(proposal.changes);
  return parsed.success ? { baseline: parsed.data.evaluation.baselineHoldoutScore, candidate: parsed.data.evaluation.candidateHoldoutScore } : null;
}

/** The outcome recorded on a decision, or undefined while its action is still open. */
function outcomeOf(decision: DecisionRecord): Record<string, unknown> | undefined {
  const outcome = decision.evidence['outcome'];
  return typeof outcome === 'object' && outcome !== null ? Object.fromEntries(Object.entries(outcome)) : undefined;
}

function targetEnvironment(capability: Capability): ReleaseEnvironment | null {
  const named = capability.selfEvolveTargetEnv.trim() || DEFAULT_TARGET_ENVIRONMENT;
  return ENVIRONMENTS.find((environment) => environment === named) ?? null;
}

function manifestHashOf(release: Release): string | null {
  try {
    return computeManifestHashFromJson(release.manifest);
  } catch {
    return null;
  }
}
