/** Lifecycle state of a release. */
export type ReleaseStatus =
  | 'draft'
  | 'review'
  | 'approved'
  | 'canary'
  | 'active'
  | 'rolled_back';

/** Deployment environment a release targets: `dev`, `staging` or `prod`. */
export type Environment = 'dev' | 'staging' | 'prod';

/** The allowed next states for each release state. {@link canTransition} reads it. */
export const RELEASE_TRANSITIONS: Record<ReleaseStatus, ReleaseStatus[]> = {
  draft: ['review'],
  review: ['draft', 'approved'],
  approved: ['canary'],
  canary: ['active', 'rolled_back'],
  active: ['rolled_back', 'canary'],
  rolled_back: ['active'],
};

/**
 * A capability version promoted toward an environment, with its approvals, canary share and
 * signature.
 */
export interface Release {
  id: string;
  capabilityId: string;
  capabilityVersion: number;
  capabilityVersionId: string | null;
  manifest: string;
  environment: Environment;
  status: ReleaseStatus;
  approvedBy: string;
  replacesReleaseId: string | null;
  createdAt: string;
  createdBy: string;
  activatedAt: string | null;
  canaryPercent: number;
  /**
   * How far back, in seconds, the canary monitor and rotation look for evaluation evidence;
   * null (or absent) judges on the newest finished run however old.
   */
  canaryWindowSeconds?: number | null;
  /**
   * The canary rule's segment expression (see `parseCanarySegment`): while the release is a
   * canary only matching requests may be served by it. Null (or absent) means every request.
   */
  canarySegmentExpr?: string | null;
  /**
   * The share (0-1) of the canary's live runs, and of its stable release's runs in its segment,
   * scored with the release's scorers for the live-traffic comparison; null (or absent) means
   * `DEFAULT_CANARY_LIVE_SAMPLE_RATE`, and 0 turns live scoring off.
   */
  canaryLiveSampleRate?: number | null;
  signature?: string | null;
  signedKeyId?: string | null;
  signedAt?: string | null;
  promotionProposalId?: string | null | undefined;
}

/** One recorded change of a release's state, with who made it and why. */
export interface ReleaseTransition {
  id: string;
  releaseId: string;
  fromStatus: ReleaseStatus | null;
  toStatus: ReleaseStatus;
  actorId: string;
  reason: string | null;
  createdAt: string;
}

/** Every release state, in lifecycle order. */
export const RELEASE_NEW_STATES: ReleaseStatus[] = [
  'draft',
  'review',
  'approved',
  'canary',
  'active',
  'rolled_back',
];

/** True when a release may move from one state to another. */
export function canTransition(from: ReleaseStatus, to: ReleaseStatus): boolean {
  return RELEASE_TRANSITIONS[from].includes(to);
}
