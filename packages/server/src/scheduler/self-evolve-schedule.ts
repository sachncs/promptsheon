import type { Release, Schedule } from '@promptsheon/shared';
import type { SelfEvolveRefusal, SelfEvolveStartResult } from '../application/self-evolve-service.js';
import type { ScheduleHandler } from './scheduler.js';

/**
 * Refusals that mean "not now" rather than "misconfigured": the next slot may
 * succeed. An autonomy refusal (level, cap, backoff, kill switch) is the
 * organization's brake working, not a fault.
 */
const TRANSIENT_REFUSALS: ReadonlySet<SelfEvolveRefusal['kind']> = new Set(['cooldown', 'in_progress', 'revision_limit', 'autonomy']);

/** Collaborators of {@link buildSelfEvolveScheduleHandler}. */
export interface SelfEvolveScheduleDeps {
  workspaces: { findOrganizationId(workspaceId: string): string | null };
  releases: { findByIdInOrg(releaseId: string, organizationId: string): Release | null };
  cycles: { start(capabilityId: string, organizationId: string, trigger: 'schedule'): Promise<SelfEvolveStartResult> };
  logger: { info(data: Record<string, unknown>, message: string): void };
}

/**
 * Handler for `self-evolve` schedules. The schedule's release names the
 * capability; the cycle itself evolves that capability's active release in
 * its target environment. A transient refusal is logged and skipped; a
 * misconfiguration throws so the scheduler reports it.
 */
export function buildSelfEvolveScheduleHandler(deps: SelfEvolveScheduleDeps): ScheduleHandler {
  return async (schedule: Schedule) => {
    const organizationId = deps.workspaces.findOrganizationId(schedule.workspaceId);
    if (!organizationId) throw new Error(`schedule ${schedule.id} belongs to a workspace without an organization`);
    const release = deps.releases.findByIdInOrg(schedule.releaseId, organizationId);
    if (!release) throw new Error(`schedule ${schedule.id} names release ${schedule.releaseId}, which no longer exists`);

    const result = await deps.cycles.start(release.capabilityId, organizationId, 'schedule');
    if (result.ok) {
      deps.logger.info({ scheduleId: schedule.id, cycleId: result.cycle.id, capabilityId: release.capabilityId }, 'scheduled self-evolve cycle started');
      return;
    }
    if (TRANSIENT_REFUSALS.has(result.refusal.kind)) {
      deps.logger.info({ scheduleId: schedule.id, capabilityId: release.capabilityId, refusal: result.refusal }, 'scheduled self-evolve cycle skipped');
      return;
    }
    throw new Error(`self-evolve schedule ${schedule.id} cannot run: ${describeRefusal(result.refusal)}`);
  };
}

function describeRefusal(refusal: SelfEvolveRefusal): string {
  switch (refusal.kind) {
    case 'disabled':
    case 'invalid_manifest':
      return refusal.reason;
    case 'no_active_release':
      return `no active release in environment '${refusal.environment}'`;
    case 'dataset_missing':
      return `evaluation dataset ${refusal.datasetId} does not exist`;
    case 'not_found':
      return 'capability not found';
    case 'precondition_failed':
      return refusal.refusal.message;
    default:
      return refusal.kind;
  }
}
