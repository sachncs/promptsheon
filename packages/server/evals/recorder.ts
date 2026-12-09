import type { ToolCallRecord, TimelineEvent } from './trajectory.js';

/**
 * Collects the tool calls, executor events and of one run
 * on a single monotonically increasing clock, so "did X happen after Y" is
 * answerable without comparing wall-clock timestamps.
 */
export class RunRecorder {
  readonly toolCalls: ToolCallRecord[] = [];
  readonly events: TimelineEvent[] = [];
  private clock = 0;

  /** Next position on the run clock. */
  tick(): number {
    this.clock += 1;
    return this.clock;
  }

  /** Records an executor status event. */
  recordEvent(kind: string, nodeId: string | undefined): void {
    this.events.push({ seq: this.tick(), kind, nodeId });
  }
}
