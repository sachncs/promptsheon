import { z } from 'zod';
import type { Dataset, DatasetCase } from '@promptsheon/shared';
import type { AutonomyGovernor } from './autonomy-governor.js';
import type { DecisionRecord, DecisionStore } from '../repos/decisions.js';
import { CASE_PROPOSED_ACTION } from '../tools/platform.js';

/** Most pending proposals read for one dataset. */
const MAX_PENDING = 100;

/** The case a proposal would add, exactly as `platform.datasets.propose_case` recorded it. */
const ProposedCaseSchema = z.object({ inputs: z.string(), expected: z.string(), description: z.string() });
const ProposalEvidenceSchema = z.object({ case: ProposedCaseSchema, executionId: z.string() });

/** A case an agent run proposed for a dataset, waiting for a person to accept or reject it. */
export interface CaseProposal {
  id: string;
  datasetId: string;
  proposedBy: string;
  executionId: string;
  rationale: string;
  proposedAt: string;
  case: z.infer<typeof ProposedCaseSchema>;
}

/** How a person decided a proposal. */
export type CaseProposalDecision =
  | { decision: 'accepted'; proposalId: string; case: DatasetCase }
  | { decision: 'rejected'; proposalId: string };

/** The proposal is not one of this dataset's in the caller's organization. */
export class CaseProposalNotFoundError extends Error {
  constructor(proposalId: string) {
    super(`case proposal ${proposalId} not found`);
    this.name = 'CaseProposalNotFoundError';
  }
}

/** The proposal was already accepted or rejected. */
export class CaseProposalDecidedError extends Error {
  constructor(proposalId: string) {
    super(`case proposal ${proposalId} was already decided`);
    this.name = 'CaseProposalDecidedError';
  }
}

/** The dataset is sealed, so only an admin may add a proposed case to it. */
export class CaseProposalSealedError extends Error {
  constructor(datasetId: string) {
    super(`dataset ${datasetId} is sealed; only admins may add cases to it`);
    this.name = 'CaseProposalSealedError';
  }
}

/** What reviewing proposals reads and writes. */
export interface CaseProposalDeps {
  decisions: Pick<DecisionStore, 'find' | 'list' | 'settleOnce'>;
  datasets: {
    findByIdInOrg(id: string, organizationId: string): Dataset | null;
    addCase(datasetId: string, data: { inputs: string; expected: string; description?: string }): DatasetCase;
  };
  governor: Pick<AutonomyGovernor, 'recordPerson'>;
  /** Runs `work` in one database transaction. */
  atomically: <T>(work: () => T) => T;
}

/**
 * Reviews the cases agent runs proposed for a dataset. A proposal changes
 * nothing until a person accepts it; accepting adds exactly the proposed
 * case, and each proposal is decided once, recorded as that person's
 * decision.
 */
export class CaseProposalService {
  constructor(private readonly deps: CaseProposalDeps) {}

  /** The dataset's proposals no one has decided yet, newest first; null for an unknown dataset. */
  pending(organizationId: string, datasetId: string): CaseProposal[] | null {
    if (!this.deps.datasets.findByIdInOrg(datasetId, organizationId)) return null;
    return this.deps.decisions.list(organizationId, { subjectKind: 'dataset', subjectId: datasetId, limit: MAX_PENDING })
      .flatMap((record) => {
        const proposal = asProposal(record);
        return proposal && !('outcome' in record.evidence) ? [proposal] : [];
      });
  }

  /**
   * Accepts or rejects a proposal. Accepting adds its case to the dataset in
   * the same transaction that marks it decided, so a proposal adds at most
   * one case even when two people decide it at once.
   */
  decide(
    organizationId: string,
    datasetId: string,
    proposalId: string,
    reviewer: { userId: string; role: string },
    choice: { accept: boolean; reason: string },
  ): CaseProposalDecision {
    const record = this.deps.decisions.find(organizationId, proposalId);
    const proposal = record ? asProposal(record) : null;
    if (!proposal || proposal.datasetId !== datasetId) throw new CaseProposalNotFoundError(proposalId);
    const dataset = this.deps.datasets.findByIdInOrg(datasetId, organizationId);
    if (!dataset) throw new CaseProposalNotFoundError(proposalId);
    if (choice.accept && dataset.sealed && reviewer.role !== 'admin') throw new CaseProposalSealedError(datasetId);

    return this.deps.atomically((): CaseProposalDecision => {
      const outcome = { decision: choice.accept ? 'accepted' : 'rejected', by: reviewer.userId, reason: choice.reason };
      if (!this.deps.decisions.settleOnce(organizationId, proposalId, outcome)) throw new CaseProposalDecidedError(proposalId);
      const added = choice.accept ? this.deps.datasets.addCase(datasetId, proposal.case) : null;
      this.deps.governor.recordPerson(organizationId, reviewer.userId, {
        action: added ? 'dataset.case.accepted' : 'dataset.case.rejected',
        subjectKind: 'dataset',
        subjectId: datasetId,
        reason: choice.reason,
        evidence: { proposalId, executionId: proposal.executionId, ...(added ? { caseId: added.id } : {}) },
      });
      return added ? { decision: 'accepted', proposalId, case: added } : { decision: 'rejected', proposalId };
    });
  }
}

/** The proposal a decision record holds, or null when it is some other decision. */
function asProposal(record: DecisionRecord): CaseProposal | null {
  if (record.action !== CASE_PROPOSED_ACTION || record.subjectKind !== 'dataset') return null;
  const evidence = ProposalEvidenceSchema.safeParse(record.evidence);
  if (!evidence.success) return null;
  return {
    id: record.id,
    datasetId: record.subjectId,
    proposedBy: record.actorId,
    executionId: evidence.data.executionId,
    rationale: record.reason,
    proposedAt: record.createdAt,
    case: evidence.data.case,
  };
}
