import type { Schedule } from '@promptsheon/shared';
import type { CanaryRotationOutcome } from '../application/canary-rotation-service.js';
import type { ReleaseEvaluationOutcome } from '../application/release-evaluation-runner.js';
import type { ScheduleHandler } from './scheduler.js';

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
}

/**
 * Handler for `eval` schedules: evaluates the schedule's release over its capability's datasets.
 * An evaluation already in flight is skipped; a misconfiguration throws so the scheduler reports it.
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
