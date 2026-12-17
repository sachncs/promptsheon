import type { EvalRun, Schedule, SseEvent } from '@promptsheon/shared';
import { detectScoreDrift } from '../evaluation/score-drift.js';
import type { AutonomyGovernor } from '../application/autonomy-governor.js';
import type { CanaryRotationOutcome } from '../application/canary-rotation-service.js';
import { ReleaseEvaluationMisconfiguredError, type ReleaseEvaluationOutcome, type ReleaseEvaluationStart } from '../application/release-evaluation-runner.js';
import type { RedTeamCampaign } from '../repos/red-team.js';
import type { ScheduleHandler } from './scheduler.js';
import { CampaignRefusedError, type RedTeamService } from '../application/red-team-service.js';
import { PreconditionFailedError } from '../application/precondition-gate.js';

type Logger = { info(data: Record<string, unknown>, message: string): void };

/** Decisions the evaluation and red-team schedules record for the spend they start. */
export const SCHEDULED_SPEND_ACTIONS = {
  /** A schedule evaluated a release by executing it over its datasets. */
  evaluation: 'schedule.evaluation',
  /** A schedule ran a red-team campaign against a release. */
  redTeam: 'schedule.red-team',
} as const;
/** What a decision record says about an unknown failure, so internals never reach an organization's records. */
const INTERNAL_ERROR = 'internal error; see the server log';

/** Collaborators shared by the release-scoped schedule handlers. */
interface ReleaseScheduleDeps {
  workspaces: { findOrganizationId(workspaceId: string): string | null };
  logger: Logger;
}

/** Records a schedule's spend as platform decisions, settled once the work ends; satisfied by `AutonomyGovernor`. */
type ScheduledSpendDecisions = Pick<AutonomyGovernor, 'recordScheduled' | 'settle'>;

function organizationOf(deps: ReleaseScheduleDeps, schedule: Schedule): string {
  const organizationId = deps.workspaces.findOrganizationId(schedule.workspaceId);
  if (!organizationId) throw new Error(`schedule ${schedule.id} belongs to a workspace without an organization`);
  return organizationId;
}

/**
 * Records, before a schedule starts work that spends, the platform decision
 * that accounts for it: work that has started spends at once, so it is
 * recorded first and settled with its cost and outcome when it ends. The
 * schedule is a person's standing instruction, so the autonomy level and
 * caps do not refuse it, and its failures do not start the backoff. It
 * counts toward the caps only when the organization chose so.
 */
function recordScheduledSpend(decisions: ScheduledSpendDecisions, organizationId: string, schedule: Schedule, action: string, work: string): string {
  return decisions.recordScheduled(organizationId, {
    actorId: `schedule:${schedule.id}`,
    action,
    subjectKind: 'release',
    subjectId: schedule.releaseId,
    reason: `schedule ${schedule.id} ${work} release ${schedule.releaseId}`,
    evidence: { scheduleId: schedule.id },
  }).id;
}

/** Collaborators of {@link buildEvalScheduleHandler}. */
export interface EvalScheduleDeps extends ReleaseScheduleDeps {
  evaluations: { start(releaseId: string, organizationId: string): Promise<ReleaseEvaluationStart> };
  decisions: ScheduledSpendDecisions;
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
 *
 * Each fire is recorded as a platform decision ({@link SCHEDULED_SPEND_ACTIONS.evaluation}) before
 * the evaluation starts, and settled with what the release's executions spent and how it ended.
 */
export function buildEvalScheduleHandler(deps: EvalScheduleDeps): ScheduleHandler {
  return async (schedule) => {
    const organizationId = organizationOf(deps, schedule);
    const decisionId = recordScheduledSpend(deps.decisions, organizationId, schedule, SCHEDULED_SPEND_ACTIONS.evaluation, 'evaluates');
    const settle = (succeeded: boolean, costUsd: number, outcome: Record<string, unknown>) =>
      deps.decisions.settle(organizationId, decisionId, { succeeded, costUsd, outcome });
    let outcome: ReleaseEvaluationOutcome;
    try {
      const started = await deps.evaluations.start(schedule.releaseId, organizationId);
      outcome = started.kind === 'started' ? await started.done : started;
    } catch (error) {
      const misconfigured = error instanceof ReleaseEvaluationMisconfiguredError;
      // A precondition's refusal names it and how its check ended, which the organization may read.
      const said = misconfigured || error instanceof PreconditionFailedError;
      settle(false, misconfigured ? error.costUsd : 0, { status: 'failed', error: said ? error.message : INTERNAL_ERROR });
      throw error;
    }
    if (outcome.kind === 'already_running') {
      settle(true, 0, { status: 'skipped', reason: 'an evaluation of the release is already running' });
      deps.logger.info({ scheduleId: schedule.id, releaseId: schedule.releaseId }, 'scheduled evaluation skipped: one is already running');
      return;
    }
    if (outcome.kind === 'already_ended') {
      settle(true, 0, { status: 'skipped', reason: 'another request continued the release\'s cut-short evaluation, and it has already ended' });
      deps.logger.info({ scheduleId: schedule.id, releaseId: schedule.releaseId }, 'scheduled evaluation skipped: another request continued the evaluation to its end');
      return;
    }
    // A stopped evaluation (cancelled, or cut short by shutdown) spent what it spent but did not succeed.
    settle(outcome.kind === 'completed', outcome.costUsd, { status: outcome.kind, runs: outcome.runs.map((run) => ({ id: run.id, status: run.status, score: run.score })) });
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
  /** How a campaign ended and what it spent; satisfied by `RedTeamStore`. */
  campaigns: { campaign(organizationId: string, id: string): Pick<RedTeamCampaign, 'status' | 'costUsd'> | null };
  decisions: ScheduledSpendDecisions;
}

/**
 * Handler for `red-team` schedules: runs a campaign against the schedule's
 * release, with the defenses on, and waits for it to end. A campaign already
 * running for the release's version is skipped; a release with no capability
 * version throws so the scheduler reports it.
 *
 * Each campaign the schedule starts is recorded as a platform decision
 * ({@link SCHEDULED_SPEND_ACTIONS.redTeam}) before it starts, and settled with
 * what it spent and how it ended.
 */
export function buildRedTeamScheduleHandler(deps: RedTeamScheduleDeps): ScheduleHandler {
  return async (schedule) => {
    const organizationId = organizationOf(deps, schedule);
    const release = deps.releases.findByIdInOrg(schedule.releaseId, organizationId);
    if (!release?.capabilityVersionId) throw new Error(`schedule ${schedule.id} names a release with no capability version to red-team`);
    const decisionId = recordScheduledSpend(deps.decisions, organizationId, schedule, SCHEDULED_SPEND_ACTIONS.redTeam, 'red-teams');
    const settle = (succeeded: boolean, costUsd: number, outcome: Record<string, unknown>) =>
      deps.decisions.settle(organizationId, decisionId, { succeeded, costUsd, outcome });
    let campaignId: string;
    try {
      campaignId = (await deps.redTeam.start({
        organizationId, capabilityVersionId: release.capabilityVersionId, releaseId: schedule.releaseId,
        trigger: 'schedule', trials: 1, withBaseline: false, createdBy: `schedule:${schedule.id}`,
      })).id;
    } catch (error) {
      if (error instanceof CampaignRefusedError && error.reason === 'already-running') {
        settle(true, 0, { status: 'skipped', reason: 'a campaign is already running for the release\'s version' });
        deps.logger.info({ scheduleId: schedule.id, releaseId: schedule.releaseId }, 'scheduled red-team campaign skipped: one is already running');
        return;
      }
      const said = error instanceof CampaignRefusedError || error instanceof PreconditionFailedError;
      settle(false, 0, { status: 'failed', error: said ? error.message : INTERNAL_ERROR });
      throw error;
    }
    await deps.redTeam.settled(campaignId);
    const campaign = deps.campaigns.campaign(organizationId, campaignId);
    // A campaign that failed keeps its own error on its record; the decision points to it.
    settle(campaign?.status === 'completed', campaign?.costUsd ?? 0, { status: campaign?.status ?? 'unknown', campaignId });
    deps.logger.info({ scheduleId: schedule.id, releaseId: schedule.releaseId, campaignId }, 'scheduled red-team campaign ended');
  };
}
