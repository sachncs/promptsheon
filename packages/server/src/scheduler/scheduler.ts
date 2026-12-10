import type { Schedule, SseEvent } from '@promptsheon/shared';
import type { DueSchedule, ScheduleRepo } from '../repos/schedule.js';
import type { SseHub } from '../sse/hub.js';

/**
 * Work run when a schedule of a registered kind fires. A thrown error marks the fire as failed and
 * advances the schedule to its next slot.
 */
export type ScheduleHandler = (schedule: Schedule) => Promise<void>;

/**
 * Polls for due schedules and runs the handler registered for each kind. A kind with no handler is
 * disabled on its first fire. Polls do not overlap and `stop` ends the interval.
 */
export class Scheduler {
  private interval: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private handlers = new Map<string, ScheduleHandler>();

  constructor(
    private scheduleRepo: ScheduleRepo,
    private sseHub: SseHub,
  ) {}

  registerHandler(kind: string, handler: ScheduleHandler): void {
    this.handlers.set(kind, handler);
  }

  start(pollIntervalMs = 10_000): void {
    if (this.interval) return;
    this.interval = setInterval(() => { this.poll().catch(console.error); }, pollIntervalMs);
    this.poll().catch(console.error);
  }

  stop(): void {
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
  }

  async poll(): Promise<void> {
    if (this.running) return;
    this.running = true;

    try {
      const now = new Date();
      const dueSchedules = await this.scheduleRepo.findDueSchedules(now);

      for (const schedule of dueSchedules) {
        const handler = this.handlers.get(schedule.kind);
        if (!handler) {
          this.scheduleRepo.update(schedule.id, { enabled: false });
          this.publish(schedule, {
            type: 'error',
            data: { scheduleId: schedule.id, error: `No handler registered for schedule kind '${schedule.kind}'. Schedule disabled.` },
            timestamp: new Date().toISOString(),
          });
          continue;
        }

        try {
          await handler(schedule);
          this.publish(schedule, {
            type: 'status',
            data: { scheduleId: schedule.id, status: 'fired' },
            timestamp: new Date().toISOString(),
          });
        } catch (e) {
          console.error(`Schedule ${schedule.id} failed:`, e);
          this.publish(schedule, {
            type: 'error',
            data: { scheduleId: schedule.id, error: e instanceof Error ? e.message : String(e) },
            timestamp: new Date().toISOString(),
          });
        } finally {
          // A failed fire still moves to the next cron slot; otherwise the
          // schedule stays due and re-fires on every poll.
          this.scheduleRepo.advance(schedule.id, new Date());
        }
      }
    } finally {
      this.running = false;
    }
  }

  /** Schedule events go only to the organization that owns the schedule's workspace. */
  private publish(schedule: DueSchedule, event: SseEvent): void {
    this.sseHub.broadcast(event, schedule.organizationId ?? undefined);
  }
}
