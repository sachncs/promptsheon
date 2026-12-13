import { describe, expect, it, vi } from 'vitest';
import {
  approvalGate,
  InvalidReleaseTransitionError,
  ReleaseApprovalRequiredError,
  ReleaseService,
  type ReleaseAudit,
  type ManifestApprovalStore,
  type ReleaseEvaluationGate,
  type ReleaseSignatureGate,
  type ReleaseStore,
} from '../../src/application/release-service.js';
import type { Release } from '@promptsheon/shared';
import type { AuditEntryInput } from '../../src/audit/chain.js';

const release: Release = {
  id: 'release-1',
  capabilityId: 'capability-1',
  capabilityVersion: 1,
  capabilityVersionId: null,
  manifest: '{}',
  environment: 'prod',
  status: 'review',
  approvedBy: '',
  replacesReleaseId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  createdBy: 'creator',
  activatedAt: null,
  canaryPercent: 0,
};

function makeService(approvers: string[] = ['reviewer-a', 'reviewer-b'], evaluationGate?: ReleaseEvaluationGate, signatureGate?: ReleaseSignatureGate, current: Release = release) {
  const store: ReleaseStore = {
    findByIdInOrg: vi.fn(() => current),
    updateStatusInOrg: vi.fn((_id, _org, status) => ({ ...current, status })),
    appendTransition: vi.fn(),
    creationActorOf: vi.fn(() => null),
  };
  const approvals: ManifestApprovalStore = {
    computeManifestHash: vi.fn(() => 'manifest-hash'),
    findApprovals: vi.fn(() => approvers.map((userId) => ({ userId, vote: 'approve' }))),
  };
  const append = vi.fn<(entry: AuditEntryInput) => void>();
  const audit: ReleaseAudit & { append: typeof append } = {
    append,
    recordChange: (change, entryOf) => {
      const result = change();
      const entry = entryOf(result);
      if (entry) append(entry);
      return result;
    },
  };
  const service = new ReleaseService(store, approvals, audit, {
    voterRole: () => 'approver',
    createId: () => 'transition-1',
    now: () => '2026-01-01T00:01:00.000Z',
  }, evaluationGate, signatureGate);
  return { service, store, approvals, audit };
}

describe('ReleaseService', () => {
  it('transitions a release and records history and audit data', () => {
    const { service, store, audit } = makeService();

    const result = service.transition({
      releaseId: release.id,
      organizationId: 'org-1',
      actorId: 'operator',
      to: 'approved',
      reason: 'verified',
    });

    expect(result.status).toBe('approved');
    expect(store.updateStatusInOrg).toHaveBeenCalledWith(release.id, 'org-1', 'approved');
    expect(store.appendTransition).toHaveBeenCalledWith({
      id: 'transition-1',
      releaseId: release.id,
      fromStatus: 'review',
      toStatus: 'approved',
      actorId: 'operator',
      reason: 'verified',
      createdAt: '2026-01-01T00:01:00.000Z',
    });
    expect(audit.append).toHaveBeenCalledOnce();
  });

  it('treats a repeated transition as an idempotent retry', () => {
    const current = { ...release, status: 'active' as const };
    const { service, store, audit } = makeService(['reviewer-a', 'reviewer-b'], undefined, undefined, current);

    const result = service.transition({
      releaseId: current.id,
      organizationId: 'org-1',
      actorId: 'operator',
      to: 'active',
    });

    expect(result).toBe(current);
    expect(store.updateStatusInOrg).not.toHaveBeenCalled();
    expect(store.appendTransition).not.toHaveBeenCalled();
    expect(audit.append).not.toHaveBeenCalled();
  });

  it('rejects invalid transitions before mutating persistence', () => {
    const { service, store } = makeService();

    expect(() => service.transition({
      releaseId: release.id,
      organizationId: 'org-1',
      actorId: 'operator',
      to: 'active',
    })).toThrow(InvalidReleaseTransitionError);
    expect(store.updateStatusInOrg).not.toHaveBeenCalled();
  });

  it('rejects activation when the approval gate is not satisfied', () => {
    const { service, store } = makeService(['reviewer-a']);

    expect(() => service.transition({
      releaseId: release.id,
      organizationId: 'org-1',
      actorId: 'operator',
      to: 'approved',
    })).toThrow(ReleaseApprovalRequiredError);
    expect(store.updateStatusInOrg).not.toHaveBeenCalled();
  });

  it('counts only approving votes: two rejections are never two approvals', () => {
    const votes = (entries: Array<[string, string]>) => ({
      computeManifestHash: () => 'hash',
      findApprovals: () => entries.map(([userId, vote]) => ({ userId, vote })),
    });
    const target = { createdBy: 'maker', manifest: '{}' };
    const approverRole = () => 'approver' as const;
    expect(approvalGate(target, votes([['a', 'reject'], ['b', 'reject']]), 'org-1', approverRole)).toMatch(/approv/);
    expect(approvalGate(target, votes([['a', 'approve'], ['b', 'reject']]), 'org-1', approverRole)).toMatch(/approv/);
    expect(approvalGate(target, votes([['a', 'approve'], ['b', 'approve']]), 'org-1', approverRole)).toBeNull();
  });

  it('rejects promotion when no passing evaluation exists', () => {
    const evaluationGate: ReleaseEvaluationGate = { hasPassingEvaluation: vi.fn(() => false) };
    const { service, store } = makeService(['reviewer-a', 'reviewer-b'], evaluationGate);

    expect(() => service.transition({
      releaseId: release.id,
      organizationId: 'org-1',
      actorId: 'operator',
      to: 'approved',
    })).toThrow('passing evaluation run is required');
    expect(store.updateStatusInOrg).not.toHaveBeenCalled();
    expect(evaluationGate.hasPassingEvaluation).toHaveBeenCalledWith(release.id, 'org-1');
  });

  it('rejects promotion when the release signature is missing', () => {
    const signatureGate: ReleaseSignatureGate = { hasValidSignature: vi.fn(() => false) };
    const { service, store } = makeService(['reviewer-a', 'reviewer-b'], undefined, signatureGate);

    expect(() => service.transition({
      releaseId: release.id,
      organizationId: 'org-1',
      actorId: 'operator',
      to: 'approved',
    })).toThrow('valid operator signature is required');
    expect(store.updateStatusInOrg).not.toHaveBeenCalled();
  });

  it('does not overwrite a release changed by a concurrent transition', () => {
    const { service, store } = makeService();
    const compareAndSwap = vi.fn(() => null);
    store.updateStatusInOrgIfCurrent = compareAndSwap;

    expect(() => service.transition({
      releaseId: release.id,
      organizationId: 'org-1',
      actorId: 'operator',
      to: 'approved',
    })).toThrow('release release-1 was not found');
    expect(compareAndSwap).toHaveBeenCalledWith(release.id, 'org-1', 'review', 'approved');
    expect(store.updateStatusInOrg).not.toHaveBeenCalled();
    expect(store.appendTransition).not.toHaveBeenCalled();
  });
});
