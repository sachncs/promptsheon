/** The part of a manifest a mutation changes. */
export type MutationKind =
  | 'prompt'
  | 'guardrail'
  | 'model'
  | 'routing'
  | 'context'
  | 'tool'
  | 'permission'
  | 'execution'
  | 'memory'
  | 'budget';

/** Who proposed a mutation: a `human`, the `system` (for example self-evolve) or a `simulator`. */
export type MutationAuthorType = 'human' | 'system' | 'simulator';
/** Assessed risk of a mutation, from `low` to `critical`. */
export type MutationRisk = 'low' | 'medium' | 'high' | 'critical';
/** Review state of a proposal: `proposed`, `validated`, `approved`, `rejected` or `abandoned`. */
export type MutationProposalStatus = 'proposed' | 'validated' | 'approved' | 'rejected' | 'abandoned';
/** Whether the candidate's evaluation is `pending`, `passed` or `failed`. */
export type MutationEvaluationStatus = 'pending' | 'passed' | 'failed';

/**
 * A proposed change from a source manifest to a candidate manifest with its rationale, scores,
 * evaluation and review. A proposal never activates by itself; it is promoted through approval and
 * the release gate.
 */
export interface MutationProposal {
  id: string;
  organizationId: string;
  sourceHash: string;
  candidateHash: string | null;
  mutationKind: MutationKind;
  changes: Record<string, unknown>;
  rationale: string;
  expectedOutcome: string;
  authorType: MutationAuthorType;
  authorId: string;
  risk: MutationRisk;
  confidence: number;
  baselineScore: number | null;
  candidateScore: number | null;
  evaluationStatus: MutationEvaluationStatus;
  status: MutationProposalStatus;
  evaluationRunId: string | null;
  decisionReason: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
  promotedReleaseId: string | null;
  promotedAt: string | null;
}
