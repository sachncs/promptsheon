import type { EvalRun, Schedule, SseEvent } from '@promptsheon/shared';
import { detectScoreDrift } from '../evaluation/score-drift.js';
import type { CanaryRotationOutcome } from '../application/canary-rotation-service.js';
import type { ReleaseEvaluationOutcome } from '../application/release-evaluation-runner.js';
import type { ScheduleHandler } from './scheduler.js';
import { CampaignRefusedError, type RedTeamService } from '../application/red-team-service.js';

type Logger = { info(data: Record<string, unknown>, message: string): void };

/** Collaborators shared by the release-scoped schedule handlers. */
interface ReleaseScheduleDeps {
  workspaces: { findOrganizationId(workspaceId: string): string | null };
  logger: Logger;
}

function organizationOf(deps: ReleaseScheduleDeps, schedule: Schedule): string {
  const organizationId = deps.workspaces.findOrganizationId(schedule.workspaceId);
  if (!organizationId) throw new Error(`schedule ${schedule.id} belongs to a workspace without an organization`);
  return organizationId;
}

/** Collaborators of {@link buildEvalScheduleHandler}. */
export interface EvalScheduleDeps extends ReleaseScheduleDeps {
  evaluations: { run(releaseId: string, organizationId: string): Promise<ReleaseEvaluationOutcome> };
  /** Earlier runs of the release, the baseline drift is measured against. */
  history: { findRunsByReleaseIdInOrg(releaseId: string, organizationId: string): EvalRun[] };
  /** Delivers a drift alert to the organization's event stream. */
  alerts: { broadcast(event: SseEvent, organizationId?: string): void };
  logger: Logger & { warn(data: Record<string, unknown>, message: string): void };
}

/**
 * Handler for `eval` schedules: evaluates the schedule's release over its capability's datasets.
 * An evaluation already in flight is skipped; a misconfiguration throws so the scheduler reports it.
 * A run scoring well below the release's recent runs on the same dataset is
 * reported as drift to the organization, even while it still passes.
 */
export function buildEvalScheduleHandler(deps: EvalScheduleDeps): ScheduleHandler {
  return async (schedule) => {
    const organizationId = organizationOf(deps, schedule);
    const outcome = await deps.evaluations.run(schedule.releaseId, organizationId);
    if (outcome.kind === 'already_running') {
      deps.logger.info({ scheduleId: schedule.id, releaseId: schedule.releaseId }, 'scheduled evaluation skipped: one is already running');
      return;
    }
    deps.logger.info({
      scheduleId: schedule.id,
      releaseId: schedule.releaseId,
      runs: outcome.runs.map((run) => ({ id: run.id, status: run.status, score: run.score })),
    }, 'scheduled evaluation finished');
    const history = deps.history.findRunsByReleaseIdInOrg(schedule.releaseId, organizationId);
    for (const run of outcome.runs) {
      const drift = detectScoreDrift(run, history);
      if (!drift) continue;
      const fields = { scheduleId: schedule.id, releaseId: schedule.releaseId, ...drift };
      deps.logger.warn(fields, 'scheduled evaluation scored below the release baseline');
      deps.alerts.broadcast({ type: 'status', data: { kind: 'score_drift', ...fields }, timestamp: new Date().toISOString() }, organizationId);
    }
  };
}

/** Collaborators of {@link buildReleaseRotationScheduleHandler}. */
export interface ReleaseRotationScheduleDeps extends ReleaseScheduleDeps {
  rotations: { rotate(releaseId: string, organizationId: string, scheduleId: string): CanaryRotationOutcome };
}

/**
 * Handler for `release-rotation` schedules: advances the schedule's canary one step. Skips are
 * logged; a missing release or a refused promotion throws so the scheduler reports it.
 */
export function buildReleaseRotationScheduleHandler(deps: ReleaseRotationScheduleDeps): ScheduleHandler {
  return async (schedule) => {
    const organizationId = organizationOf(deps, schedule);
    const outcome = deps.rotations.rotate(schedule.releaseId, organizationId, schedule.id);
    deps.logger.info({ scheduleId: schedule.id, releaseId: schedule.releaseId, ...outcome }, 'scheduled release rotation finished');
  };
}

/** Collaborators of {@link buildRedTeamScheduleHandler}. */
export interface RedTeamScheduleDeps extends ReleaseScheduleDeps {
  releases: { findByIdInOrg(id: string, organizationId: string): { capabilityVersionId: string | null } | null };
  redTeam: Pick<RedTeamService, 'start' | 'settled'>;
}

/**
 * Handler for `red-team` schedules: runs a campaign against the schedule's
 * release, with the defenses on, and waits for it to end. A campaign already
 * running for the release's version is skipped; a release with no capability
 * version throws so the scheduler reports it.
 */
export function buildRedTeamScheduleHandler(deps: RedTeamScheduleDeps): ScheduleHandler {
  return async (schedule) => {
    const organizationId = organizationOf(deps, schedule);
    const release = deps.releases.findByIdInOrg(schedule.releaseId, organizationId);
    if (!release?.capabilityVersionId) throw new Error(`schedule ${schedule.id} names a release with no capability version to red-team`);
    let campaignId: string;
    try {
      campaignId = deps.redTeam.start({
        organizationId, capabilityVersionId: release.capabilityVersionId, releaseId: schedule.releaseId,
        trigger: 'schedule', trials: 1, withBaseline: false, createdBy: `schedule:${schedule.id}`,
      }).id;
    } catch (error) {
      if (error instanceof CampaignRefusedError && error.reason === 'already-running') {
        deps.logger.info({ scheduleId: schedule.id, releaseId: schedule.releaseId }, 'scheduled red-team campaign skipped: one is already running');
        return;
      }
      throw error;
    }
    await deps.redTeam.settled(campaignId);
    deps.logger.info({ scheduleId: schedule.id, releaseId: schedule.releaseId, campaignId }, 'scheduled red-team campaign ended');
  };
}
