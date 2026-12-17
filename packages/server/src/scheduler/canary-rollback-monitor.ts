import type { AutonomyGovernor } from '../application/autonomy-governor.js';
import type { CanaryAssessment, CanaryRollbackService } from '../application/canary-rollback-service.js';
import type { ReleaseRepo } from '../repos/release.js';

/** Who the monitor's rollbacks name, in the assessment and in their decision records. */
export const CANARY_MONITOR_ACTOR = 'canary-monitor';
/** Action of the decision the monitor records for each release it rolled back. */
export const CANARY_ROLLED_BACK_ACTION = 'canary.rolled-back';

/** Minimal structured logger the monitor reports through. */
export interface CanaryRollbackMonitorLogger {
  info(data: Record<string, unknown>, message: string): void;
  error(data: Record<string, unknown>, message: string): void;
}

/**
 * Periodically assesses every canary and stops cleanly during shutdown: on
 * its evaluations and, where live runs are scored, on live traffic against
 * its stable release in its segment (see `CanaryRollbackService`).
 *
 * A rollback the monitor makes is the platform acting on its own, so each is
 * recorded as a platform decision with its evidence and outcome. Rollback is
 * a brake, not an autonomous change to an agent, so it is never refused by
 * the organization's autonomy level, kill switch or caps.
 */
export class CanaryRollbackMonitor {
  private interval: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    private readonly releases: ReleaseRepo,
    private readonly rollback: CanaryRollbackService,
    private readonly logger: CanaryRollbackMonitorLogger,
    private readonly decisions: Pick<AutonomyGovernor, 'recordPlatform'>,
  ) {}

  start(periodMs = 60_000): void {
    if (this.interval) return;
    this.interval = setInterval(() => { void this.poll(); }, periodMs);
    void this.poll();
  }

  stop(): void {
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
  }

  async poll(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const candidate of this.releases.listCanaryReleases()) {
        // One failing release must not starve the assessment of the others.
        try {
          const result = this.rollback.assess(candidate.releaseId, candidate.organizationId, `system:${CANARY_MONITOR_ACTOR}`);
          if (result.action === 'rolled_back') {
            this.logger.info({ ...result }, 'canary release automatically rolled back');
            this.recordRollback(candidate.organizationId, result);
          } else if (result.action === 'rollback_failed') {
            // The regressed release is still serving: say so loudly and keep a record; the next poll tries again.
            this.logger.error({ ...result }, 'canary release regressed but its rollback failed');
            this.recordRollback(candidate.organizationId, result);
          }
        } catch (error) {
          this.logger.error({ error, releaseId: candidate.releaseId }, 'canary assessment failed');
        }
      }
    } catch (error) {
      this.logger.error({ error }, 'canary rollback monitor poll failed');
    } finally {
      this.running = false;
    }
  }

  /** The rollback has committed or failed when it is recorded, so its decision carries its outcome from the start. */
  private recordRollback(organizationId: string, result: CanaryAssessment): void {
    try {
      this.decisions.recordPlatform(organizationId, {
        actorId: CANARY_MONITOR_ACTOR,
        action: CANARY_ROLLED_BACK_ACTION,
        subjectKind: 'release',
        subjectId: result.releaseId,
        reason: result.reason,
        evidence: {
          ...(result.evaluationId ? { evaluationId: result.evaluationId } : {}),
          ...(result.comparison ? { comparison: result.comparison } : {}),
          ...(result.live ? { live: result.live } : {}),
          outcome: result.action === 'rolled_back'
            ? { status: 'rolled-back', ...(result.targetReleaseId ? { restoredReleaseId: result.targetReleaseId } : {}) }
            : { status: 'failed', error: result.reason },
        },
      });
    } catch (error) {
      this.logger.error({ error, releaseId: result.releaseId }, 'canary rollback decision could not be recorded');
    }
  }
}
