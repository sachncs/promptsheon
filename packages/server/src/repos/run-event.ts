import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { SseEvent, SseEventType } from '@promptsheon/shared';

/** Every {@link SseEventType}; the compiler checks the list stays complete. */
const SSE_EVENT_TYPES = ['log', 'progress', 'status', 'error', 'complete', 'heartbeat', 'alert'] as const satisfies readonly SseEventType[];
type MissingEventType = Exclude<SseEventType, (typeof SSE_EVENT_TYPES)[number]>;
const allEventTypesListed: [MissingEventType] extends [never] ? true : false = true;
void allEventTypesListed;

/** How a stored event is read back: the fields a stream needs; the payload is kept as written. */
const StoredEventSchema = z.object({
  type: z.enum(SSE_EVENT_TYPES),
  data: z.unknown(),
  timestamp: z.string(),
  executionId: z.string().optional(),
});

/**
 * The ordered event log of each run, per organization: what a stream of the
 * run replays, whichever process ran it.
 */
export class RunEventRepo {
  constructor(private readonly db: Database.Database) {}

  /**
   * Append `event` to the organization's run `runId` and return its sequence
   * number: one more than the run's last event, from 1.
   */
  append(organizationId: string, runId: string, event: SseEvent): number {
    const { sequence: _ignored, ...stored } = event;
    const row = this.db.prepare(`
      INSERT INTO run_events (organization_id, run_id, seq, event_json, created_at)
      SELECT ?, ?, COALESCE(MAX(seq), 0) + 1, ?, ?
      FROM run_events WHERE organization_id = ? AND run_id = ?
      RETURNING seq
    `).get(organizationId, runId, JSON.stringify(stored), new Date().toISOString(), organizationId, runId) as { seq: number };
    return row.seq;
  }

  /**
   * The organization's events of run `runId` after sequence `after`, in
   * order, at most `limit`. Another organization's run reads as empty.
   */
  listAfter(organizationId: string, runId: string, after: number, limit = 500): SseEvent[] {
    const rows = this.db.prepare(`
      SELECT seq, event_json FROM run_events
      WHERE organization_id = ? AND run_id = ? AND seq > ?
      ORDER BY seq LIMIT ?
    `).all(organizationId, runId, after, limit) as Array<{ seq: number; event_json: string }>;
    return rows.map((row) => {
      const event = StoredEventSchema.parse(JSON.parse(row.event_json));
      return {
        type: event.type,
        data: event.data,
        timestamp: event.timestamp,
        ...(event.executionId === undefined ? {} : { executionId: event.executionId }),
        sequence: row.seq,
      };
    });
  }

  /** Delete events written before `cutoff`; returns how many were deleted. */
  pruneBefore(cutoff: Date): number {
    return this.db.prepare('DELETE FROM run_events WHERE created_at < ?').run(cutoff.toISOString()).changes;
  }
}
