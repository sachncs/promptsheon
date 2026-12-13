import type { Manifest } from '@promptsheon/shared';
import type { AuditChain } from '../audit/chain.js';
import type { MemberRoleLookup } from '../middleware/effective-role.js';
import { countingApprovers } from './release-service.js';

/** A persisted maker-checker vote returned by the approval workflow. */
interface ManifestApproval {
  userId: string;
  vote: string;
  comment: string;
  createdAt: string;
}

/** Persistence boundary required by manifest approval use cases. */
export interface ManifestApprovalStore {
  findByHashInOrg(hash: string, organizationId: string): Manifest | null;
  upsertApproval(hash: string, organizationId: string, userId: string, vote: 'approve' | 'reject', comment: string): void;
  findApprovals(hash: string, organizationId: string): ManifestApproval[];
}

/** Audit boundary required by state-changing approval use cases: a vote and its audit entry commit together. */
export type ManifestApprovalAudit = Pick<AuditChain, 'recordChange'>;

/** Result of reading or recording a manifest approval decision. */
export interface ManifestApprovalSummary {
  hash: string;
  approvals: ManifestApproval[];
  /** Approvers the maker-checker gate would count now (see {@link countingApprovers}). */
  distinctApprovers: number;
}

/** Coordinates manifest existence, voting, persistence, and audit recording. */
export class ManifestApprovalService {
  constructor(
    private readonly store: ManifestApprovalStore,
    private readonly audit: ManifestApprovalAudit,
    /** Current organization roles, so the reported approver count follows the release gate's rule. */
    private readonly voterRole: MemberRoleLookup,
  ) {}

  /** Approvals of `organizationId`'s manifest `hash`, or null when it has no such manifest. */
  get(hash: string, organizationId: string): ManifestApprovalSummary | null {
    if (!this.store.findByHashInOrg(hash, organizationId)) return null;
    return this.summary(hash, organizationId);
  }

  /** Records `userId`'s vote on `organizationId`'s manifest `hash`; null when it has no such manifest. */
  vote(hash: string, organizationId: string, userId: string, vote: 'approve' | 'reject', comment: string): ManifestApprovalSummary | null {
    if (!this.store.findByHashInOrg(hash, organizationId)) return null;

    // The vote and its audit entry commit together, so a refused vote counts toward no approval.
    this.audit.recordChange(
      () => this.store.upsertApproval(hash, organizationId, userId, vote, comment),
      () => ({ userId, action: `manifest.${vote}`, resource: 'manifest', details: JSON.stringify({ manifestHash: hash, comment }), resourceKind: 'manifest', resourceId: hash, organizationId }),
    );
    return this.summary(hash, organizationId);
  }

  private summary(hash: string, organizationId: string): ManifestApprovalSummary {
    const approvals = this.store.findApprovals(hash, organizationId);
    return {
      hash,
      approvals,
      distinctApprovers: countingApprovers(approvals, organizationId, this.voterRole).length,
    };
  }
}
