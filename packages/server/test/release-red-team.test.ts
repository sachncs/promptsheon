import { describe, expect, it } from 'vitest';
import type { Release } from '@promptsheon/shared';
import type { AuditEntryInput } from '../src/audit/chain.js';
import { CampaignRefusedError, type CampaignRequest } from '../src/application/red-team-service.js';
import { NO_CAPABILITY_VERSION_REASON, RED_TEAM_NOT_STARTED_ACTION, releaseCandidateRedTeam } from '../src/application/release-red-team.js';

const ORG = 'org-1';

function candidate(capabilityVersionId: string | null): Release {
  return {
    id: 'rel-1', capabilityId: 'cap-1', capabilityVersion: 1, capabilityVersionId, manifest: '{}', environment: 'prod', status: 'review',
    approvedBy: '', replacesReleaseId: null, createdAt: '2026-12-01T00:00:00.000Z', createdBy: 'u-1', activatedAt: null, canaryPercent: 0,
  };
}

function harness(start: (request: CampaignRequest) => unknown, append: (entry: AuditEntryInput) => unknown = () => undefined) {
  const started: CampaignRequest[] = [];
  const audited: AuditEntryInput[] = [];
  const errors: object[] = [];
  const hook = releaseCandidateRedTeam({
    redTeam: { start: async (request) => { started.push(request); return start(request); } },
    audit: { append: (entry) => { audited.push(entry); return append(entry); } },
    logger: { warn: () => undefined, error: (data) => { errors.push(data); } },
  });
  return { hook, started, audited, errors };
}

/** Lets the campaign the hook started without waiting settle, and its refusal be recorded. */
const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('the red-team campaign of a release candidate', () => {
  it('starts one trial against the version the release names, recording nothing more', () => {
    const { hook, started, audited } = harness(() => ({ id: 'campaign-1' }));
    hook(candidate('cv-1'), ORG);
    expect(started).toEqual([expect.objectContaining({ organizationId: ORG, capabilityVersionId: 'cv-1', releaseId: 'rel-1', trigger: 'release', trials: 1 })]);
    expect(audited).toEqual([]);
  });

  it('records in the release\'s audit history that a candidate naming no version was not red-teamed', () => {
    const { hook, started, audited } = harness(() => undefined);
    hook(candidate(null), ORG);
    expect(started).toEqual([]);
    expect(audited).toEqual([expect.objectContaining({
      action: RED_TEAM_NOT_STARTED_ACTION, resource: 'release', resourceKind: 'release', resourceId: 'rel-1', organizationId: ORG,
    })]);
    expect(JSON.parse(audited[0]!.details)).toEqual({ releaseId: 'rel-1', reason: NO_CAPABILITY_VERSION_REASON });
  });

  it('records a refused campaign with its reason instead of swallowing it, without throwing', async () => {
    const { hook, audited } = harness(() => { throw new CampaignRefusedError('no such capability version', 'not-found'); });
    expect(() => hook(candidate('cv-gone'), ORG)).not.toThrow();
    await settled();
    expect(JSON.parse(audited[0]!.details)).toEqual({ releaseId: 'rel-1', reason: 'no such capability version' });
  });

  it('never throws, even when the audit log refuses the record', async () => {
    const { hook, errors } = harness(() => { throw new Error('busy'); }, () => { throw new Error('database is locked'); });
    expect(() => hook(candidate('cv-1'), ORG)).not.toThrow();
    await settled();
    expect(errors).toHaveLength(1);
  });
});
