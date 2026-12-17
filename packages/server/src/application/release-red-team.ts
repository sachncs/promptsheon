import type { Release } from '@promptsheon/shared';
import type { AuditEntryInput } from '../audit/chain.js';
import type { CampaignRequest } from './red-team-service.js';

/** Audit action recorded on a release candidate whose automatic red-team campaign did not start. */
export const RED_TEAM_NOT_STARTED_ACTION = 'release.red_team_not_started';

/** Why a candidate naming no capability version gets no campaign. */
export const NO_CAPABILITY_VERSION_REASON = 'the release names no capability version to attack';

/** What starting a candidate's red-team campaign needs; satisfied by `RedTeamService`, `AuditChain` and the app logger. */
export interface ReleaseRedTeamDeps {
  redTeam: { start(request: CampaignRequest): Promise<unknown> };
  audit: { append(entry: AuditEntryInput): unknown };
  logger: { warn(data: object, message: string): void; error(data: object, message: string): void };
}

/**
 * The `onCandidate` hook that red-teams each release candidate with one
 * trial. A campaign never blocks the release, so the hook never throws and
 * starts the campaign without waiting for it; but a candidate that gets no
 * campaign (it names no capability version, or the campaign was refused,
 * a precondition of its capability not passing among the reasons) is recorded in the release's audit history with the
 * reason, so the missing red-team run is seen rather than silently absent.
 */
export function releaseCandidateRedTeam(deps: ReleaseRedTeamDeps): (release: Release, organizationId: string) => void {
  const notStarted = (release: Release, organizationId: string, reason: string): void => {
    deps.logger.warn({ releaseId: release.id, reason }, 'red-team campaign for a release candidate did not start');
    try {
      deps.audit.append({
        userId: 'system',
        action: RED_TEAM_NOT_STARTED_ACTION,
        resource: 'release',
        details: JSON.stringify({ releaseId: release.id, reason }),
        resourceKind: 'release',
        resourceId: release.id,
        organizationId,
      });
    } catch (error) {
      // The release has already moved to review; failing to record the gap must not undo or fail that move.
      deps.logger.error({ releaseId: release.id, err: error }, 'missing red-team campaign could not be recorded in the audit log');
    }
  };

  return (release, organizationId) => {
    if (!release.capabilityVersionId) {
      notStarted(release, organizationId, NO_CAPABILITY_VERSION_REASON);
      return;
    }
    deps.redTeam.start({
      organizationId,
      capabilityVersionId: release.capabilityVersionId,
      releaseId: release.id,
      trigger: 'release',
      trials: 1,
      withBaseline: false,
      createdBy: `release:${release.id}`,
    }).catch((error: unknown) => {
      notStarted(release, organizationId, error instanceof Error ? error.message : String(error));
    });
  };
}
