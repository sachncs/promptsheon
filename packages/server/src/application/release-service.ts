import {
  canTransition,
  type OrgRole,
  type Release,
  type ReleasePromotionChecks,
  type ReleaseStatus,
} from '@promptsheon/shared';
import { randomUUID } from 'node:crypto';
import type { AuditChain } from '../audit/chain.js';
import type { MemberRoleLookup } from '../middleware/effective-role.js';

const MIN_APPROVERS = 2;

/**
 * Roles whose approval counts toward the maker-checker gate. Read at gate
 * time rather than when the vote was cast, so a vote from someone later
 * demoted or removed (or cast by an editor before voting was restricted)
 * stops counting.
 */
const APPROVING_ROLES: ReadonlySet<OrgRole> = new Set<OrgRole>(['approver', 'admin']);

/** Raised when a release id is not visible in the requested organization. */
export class ReleaseNotFoundError extends Error {
  constructor(releaseId: string) {
    super(`release ${releaseId} was not found`);
    this.name = 'ReleaseNotFoundError';
  }
}

/** Raised when a release state transition is not allowed by the domain. */
export class InvalidReleaseTransitionError extends Error {
  constructor(from: ReleaseStatus, to: ReleaseStatus) {
    super(`cannot transition from ${from} to ${to}`);
    this.name = 'InvalidReleaseTransitionError';
  }
}

/** Raised when a release does not satisfy the maker-checker approval gate. */
export class ReleaseApprovalRequiredError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'ReleaseApprovalRequiredError';
  }
}

/** Raised when a concurrent release update prevents an atomic promotion. */
export class ReleasePromotionConflictError extends Error {
  constructor(releaseId: string) {
    super(`release ${releaseId} changed before canary promotion could complete`);
    this.name = 'ReleasePromotionConflictError';
  }
}

/** Dependencies that make release transitions deterministic and testable. */
export interface ReleaseServiceDependencies {
  /**
   * Each voter's current role in the release's organization. Required, so a
   * service cannot be built that counts approvals without checking who cast
   * them. `MembershipRepo.findOrgRole` implements it.
   */
  voterRole: MemberRoleLookup;
  createId?: () => string;
  now?: () => string;
  /**
   * Told of each release that becomes a candidate (moves to `review`), after
   * the move is recorded. It must not throw; red teaming starts here.
   */
  onCandidate?: (release: Release, organizationId: string) => void;
}

/** Input required to transition a release in an organization. */
export interface TransitionReleaseInput {
  releaseId: string;
  organizationId: string;
  actorId: string;
  to: ReleaseStatus;
  reason?: string;
}

/** Persistence port required by the release transition use case. */
export interface ReleaseStore {
  findByIdInOrg(releaseId: string, organizationId: string): Release | null;
  updateStatusInOrg(releaseId: string, organizationId: string, status: ReleaseStatus): Release | null;
  updateStatusInOrgIfCurrent?(releaseId: string, organizationId: string, expected: ReleaseStatus, status: ReleaseStatus): Release | null;
  promoteCanaryAtomicallyInOrg?(releaseId: string, organizationId: string): { activated: Release; retired: Release | null } | null;
  appendTransition(row: {
    id: string;
    releaseId: string;
    fromStatus: ReleaseStatus;
    toStatus: ReleaseStatus;
    actorId: string;
    reason: string | null;
    createdAt: string;
  }): void;
  /**
   * The actor recorded on the release's creation transition, or null when it
   * has none. Names the maker of a release stored before its creator was
   * recorded on the release itself.
   */
  creationActorOf(releaseId: string): string | null;
}

/** Approval lookup port required by the maker-checker gate. */
export interface ManifestApprovalStore {
  computeManifestHash(manifestJson: string): string;
  /** Every vote cast on the manifest, approving or not. */
  findApprovals(manifestHash: string, organizationId: string): Array<{ userId: string; vote: string }>;
}

/** Audit port required by the release transition use case. */
export interface AuditWriter {
  append(entry: {
    userId: string;
    action: string;
    resource: string;
    details: string;
    resourceKind: string;
    resourceId: string;
    /** The organization the action was taken in; omitted, the actor's home organization is used. */
    organizationId?: string;
  }): void;
}

/**
 * Audit port of the release transition use case: a transition, its history
 * and its audit entry are committed together.
 */
export type ReleaseAudit = Pick<AuditChain, 'recordChange'>;

/** Evaluation gate used before a release can become approvable or active. */
export interface ReleaseEvaluationGate {
  hasPassingEvaluation(releaseId: string, organizationId: string): boolean;
}

/**
 * Port that says whether a release carries a valid signature; consulted before activation when
 * signing is required.
 */
export interface ReleaseSignatureGate {
  hasValidSignature(release: Release, organizationId: string): boolean;
}

/**
 * The distinct voters whose vote counts toward the maker-checker gate of `organizationId`'s
 * manifest: each cast an `approve` vote and holds the approver or admin role in `organizationId`
 * now (looked up through `voterRole`, not when the vote was cast). This is the one counting rule
 * behind {@link approvalGate} and every approver count reported to users, so a reported count
 * never claims approvals the gate would not accept. The creator's own vote is not singled out
 * here; the gate refuses a self-approved release separately.
 */
export function countingApprovers(
  votes: ReadonlyArray<{ readonly userId: string; readonly vote: string }>,
  organizationId: string,
  voterRole: MemberRoleLookup,
): string[] {
  const approvers = new Set(votes.filter((vote) => vote.vote === 'approve').map((vote) => vote.userId));
  return [...approvers].filter((userId) => {
    const role = voterRole(organizationId, userId);
    return role !== null && APPROVING_ROLES.has(role);
  });
}

/**
 * Evaluate the maker-checker gate for a release manifest.
 *
 * Activation requires two distinct people approving `organizationId`'s copy
 * of the manifest, and the creator may not be one of them. Only `approve`
 * votes count: a rejection is a voter's objection, never an approval. A vote
 * counts only while its voter holds the approver or admin role in
 * `organizationId` (looked up through `voterRole` now, not when the vote was
 * cast), so an editor's vote, a demoted member's or a removed member's never
 * satisfies the gate. Votes are cast by organization members only, so nothing
 * the platform does on its own can satisfy this gate. A creator's own approve
 * vote blocks the release whatever their role. A release whose creator is unknown (empty) is
 * refused outright: without a maker the gate could not tell a self-approval
 * from an independent one. The rule is deliberately independent of HTTP concerns.
 */
export function approvalGate(
  release: Pick<Release, 'createdBy' | 'manifest'>,
  manifestRepo: ManifestApprovalStore,
  organizationId: string,
  voterRole: MemberRoleLookup,
): string | null {
  if (release.createdBy === '') {
    return 'release has no recorded creator, so maker-checker cannot be enforced; create the release again';
  }
  const manifestHash = manifestRepo.computeManifestHash(release.manifest);
  const votes = manifestRepo.findApprovals(manifestHash, organizationId);
  if (votes.some((vote) => vote.vote === 'approve' && vote.userId === release.createdBy)) {
    return 'creator cannot approve their own release (maker-checker)';
  }
  const counted = countingApprovers(votes, organizationId, voterRole);
  if (counted.length < MIN_APPROVERS) {
    return `insufficient approvers (${counted.length}/${MIN_APPROVERS})`;
  }
  return null;
}

/**
 * A release's promotion gates as they stand: the maker-checker approvals, a passing evaluation and
 * a valid operator signature (each `required` only when the service enforces it), and `blockedBy`,
 * the refusal a promotion would give now or null when every gate is met.
 */
export type PromotionChecks = Omit<ReleasePromotionChecks, 'releaseId' | 'status'>;

/** Application use case for controlled release state transitions. */
export class ReleaseService {
  private readonly createId: () => string;
  private readonly now: () => string;
  private readonly onCandidate: ((release: Release, organizationId: string) => void) | undefined;
  private readonly voterRole: MemberRoleLookup;

  constructor(
    private readonly repo: ReleaseStore,
    private readonly manifestRepo: ManifestApprovalStore,
    private readonly auditChain: ReleaseAudit,
    dependencies: ReleaseServiceDependencies,
    private readonly evaluationGate?: ReleaseEvaluationGate,
    private readonly signatureGate?: ReleaseSignatureGate,
  ) {
    this.createId = dependencies.createId ?? randomUUID;
    this.now = dependencies.now ?? (() => new Date().toISOString());
    this.onCandidate = dependencies.onCandidate;
    this.voterRole = dependencies.voterRole;
  }

  /**
   * Why the release may not move to `approved`, `canary` or `active` now:
   * the people's approvals, a passing evaluation or a valid operator
   * signature it still lacks. Null when every gate is met. Reads only, so a
   * caller can learn whether a transition would be refused before acting.
   *
   * @throws ReleaseNotFoundError when the release is not the organization's.
   */
  gateFailure(releaseId: string, organizationId: string): string | null {
    const release = this.repo.findByIdInOrg(releaseId, organizationId);
    if (!release) throw new ReleaseNotFoundError(releaseId);
    return this.gateFailureOf(release, organizationId);
  }

  /**
   * Each promotion gate of the release as it stands now, and the refusal a move to `approved`,
   * `canary` or `active` would give ({@link gateFailure}). Reads only, so the console can show
   * which gate is unmet, and offer the move once none is, without guessing the rules itself.
   *
   * @throws ReleaseNotFoundError when the release is not the organization's.
   */
  promotionChecks(releaseId: string, organizationId: string): PromotionChecks {
    const release = this.repo.findByIdInOrg(releaseId, organizationId);
    if (!release) throw new ReleaseNotFoundError(releaseId);
    return this.checksOf(release, organizationId);
  }

  private checksOf(release: Release, organizationId: string): PromotionChecks {
    // Releases created before the creator was recorded carry '' and are judged
    // against the actor of their creation transition instead.
    const createdBy = release.createdBy || (this.repo.creationActorOf(release.id) ?? '');
    const approvalFailure = approvalGate({ createdBy, manifest: release.manifest }, this.manifestRepo, organizationId, this.voterRole);
    const votes = this.manifestRepo.findApprovals(this.manifestRepo.computeManifestHash(release.manifest), organizationId);
    const counted = countingApprovers(votes, organizationId, this.voterRole).filter((userId) => userId !== createdBy).length;
    const evaluationMet = this.evaluationGate ? this.evaluationGate.hasPassingEvaluation(release.id, organizationId) : true;
    const signatureMet = this.signatureGate ? this.signatureGate.hasValidSignature(release, organizationId) : true;
    const blockedBy = approvalFailure
      ?? (evaluationMet ? null : 'a passing evaluation run is required before release promotion')
      ?? (signatureMet ? null : 'a valid operator signature is required before release promotion');
    return {
      approvals: { counted, required: MIN_APPROVERS, met: approvalFailure === null, detail: approvalFailure },
      evaluation: { required: this.evaluationGate !== undefined, met: evaluationMet },
      signature: { required: this.signatureGate !== undefined, met: signatureMet },
      blockedBy,
    };
  }

  private gateFailureOf(release: Release, organizationId: string): string | null {
    return this.checksOf(release, organizationId).blockedBy;
  }

  /**
   * Transition a release and record its history and audit event. The status
   * change, its history and the audit entry commit together, so a refused
   * write moved nothing and its retry makes the transition afresh.
   */
  transition(input: TransitionReleaseInput): Release {
    const existing = this.repo.findByIdInOrg(input.releaseId, input.organizationId);
    if (!existing) throw new ReleaseNotFoundError(input.releaseId);
    // A client may retry after the first request committed. Return the
    // durable desired state without duplicating history or re-running gates.
    if (existing.status === input.to) return existing;
    if (!canTransition(existing.status, input.to)) {
      throw new InvalidReleaseTransitionError(existing.status, input.to);
    }

    if (input.to === 'approved' || input.to === 'canary' || input.to === 'active') {
      const gateFailure = this.gateFailureOf(existing, input.organizationId);
      if (gateFailure) throw new ReleaseApprovalRequiredError(gateFailure);
    }

    const updated = this.auditChain.recordChange(() => {
      const shouldPromoteCanary = input.to === 'active'
        && existing.status === 'canary'
        && this.repo.promoteCanaryAtomicallyInOrg !== undefined;
      const canaryPromotion = shouldPromoteCanary
        ? this.repo.promoteCanaryAtomicallyInOrg!(input.releaseId, input.organizationId)
        : undefined;
      if (shouldPromoteCanary && !canaryPromotion) throw new ReleasePromotionConflictError(input.releaseId);
      const changed = canaryPromotion
        ? canaryPromotion.activated
        : this.repo.updateStatusInOrgIfCurrent
          ? this.repo.updateStatusInOrgIfCurrent(input.releaseId, input.organizationId, existing.status, input.to)
          : this.repo.updateStatusInOrg(input.releaseId, input.organizationId, input.to);
      if (!changed) throw new ReleaseNotFoundError(input.releaseId);

      if (canaryPromotion?.retired) {
        this.repo.appendTransition({
          id: this.createId(),
          releaseId: canaryPromotion.retired.id,
          fromStatus: 'active',
          toStatus: 'rolled_back',
          actorId: input.actorId,
          reason: `retired for canary promotion of ${input.releaseId}`,
          createdAt: this.now(),
        });
      }

      this.repo.appendTransition({
        id: this.createId(),
        releaseId: input.releaseId,
        fromStatus: existing.status,
        toStatus: input.to,
        actorId: input.actorId,
        reason: input.reason ?? null,
        createdAt: this.now(),
      });
      return changed;
    }, () => ({
      userId: input.actorId,
      action: `release.${input.to}`,
      resource: 'release',
      details: JSON.stringify({
        releaseId: input.releaseId,
        from: existing.status,
        to: input.to,
        reason: input.reason,
      }),
      resourceKind: 'release',
      resourceId: input.releaseId,
      organizationId: input.organizationId,
    }));
    // Starting a red-team review is not a database write, so it follows the commit.
    if (input.to === 'review') this.onCandidate?.(updated, input.organizationId);
    return updated;
  }
}
