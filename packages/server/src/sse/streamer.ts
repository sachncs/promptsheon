import type { SseClient, SseEvent, SseEventType } from '@promptsheon/shared';
import type { FastifyReply } from 'fastify';
import { runIdOf, SseHub } from './hub.js';
import { SseServerClient } from './client.js';

/** Reads a run's stored events (see `RunEventRepo`). */
export interface RunEventReader {
  listAfter(organizationId: string, runId: string, after: number): SseEvent[];
}

/** How a streamer also reads its run's stored events, for runs another process executes. */
export interface RunEventLogOptions {
  reader: RunEventReader;
  /** Resume after this sequence (a client's `Last-Event-ID`); 0 replays from the start. */
  after?: number;
  /** How often to read new stored events. */
  pollMs?: number;
  /**
   * Whether the run has ended. Read when a poll finds no new events, so a
   * stream of a run that died without a completion event still ends.
   */
  isRunOver?: () => boolean;
  /** Called once the stream sent its final frame. */
  onDone?: () => void;
}

/** How often a streamer reads its run's stored events: short enough to feel live. */
const RUN_EVENT_POLL_MS = 100;

type StreamEventName =
  | 'execution_start'
  | 'node_start'
  | 'node_complete'
  | 'node_failed'
  | 'node_skipped'
  | 'redteam_blocked'
  | 'cost_cap_blocked'
  | 'execution_complete'
  | 'run_refused'
  | 'done';

/**
 * Forward executor hub events for a single execution to a Fastify
 * reply as Server-Sent Events. The streamer acts as an SseClient
 * subscribed to its organization's events; the SseHub calls `send()`
 * for each of them and the streamer writes only those that belong to
 * its execution.
 *
 * MUST be opened before the executor runs and MUST be closed
 * when the request ends. Forgetting close pins the hub listener
 * and the Fastify reply.
 */
export class ExecutionSseStreamer implements SseClient {
  id: string;
  private inner: SseServerClient;
  private closed = false;
  private completionFired = false;
  /** Highest stored sequence already sent; events at or below it are duplicates. */
  private lastSequence: number;
  private poller: NodeJS.Timeout | undefined;

  constructor(
    private reply: FastifyReply,
    private hub: SseHub,
    private organizationId: string,
    private executionId: string,
    private readonly log?: RunEventLogOptions,
  ) {
    this.id = `streamer:${executionId}`;
    this.inner = new SseServerClient(reply, this.id);
    this.lastSequence = log?.after ?? 0;
  }

  /**
   * Start streaming: events this process broadcasts arrive through the hub;
   * with a run-event log, the run's stored events are read too, so events of
   * a run another process executes arrive as well, each once.
   */
  open(): void {
    if (this.closed) return;
    this.hub.subscribe(this.organizationId, this);
    if (!this.log) return;
    this.poll();
    this.poller = setInterval(() => this.poll(), this.log.pollMs ?? RUN_EVENT_POLL_MS);
    this.poller.unref();
  }

  private poll(): void {
    if (this.closed || this.completionFired || !this.log) return;
    const events = this.log.reader.listAfter(this.organizationId, this.executionId, this.lastSequence);
    for (const event of events) this.send(event);
    if (events.length === 0 && this.log.isRunOver?.()) {
      // Read once more: the run's last events may have landed after the read above.
      for (const event of this.log.reader.listAfter(this.organizationId, this.executionId, this.lastSequence)) this.send(event);
      this.sendDone();
    }
  }

  /**
   * SseClient.send — invoked by SseHub for every event of the
   * organization. Drops events of other executions (and events that
   * name no execution), then maps the executor's `kind` payload onto
   * the SSE event names callers expect.
   */
  send(event: SseEvent): void {
    if (this.closed) return;
    const data = isRecord(event.data) ? event.data : {};
    if (runIdOf(event) !== this.executionId) return;
    if (event.sequence !== undefined) {
      if (event.sequence <= this.lastSequence) return;
      // Events before this one may come from another process and not be read yet: send them first, in order.
      if (this.log && event.sequence > this.lastSequence + 1) {
        for (const earlier of this.log.reader.listAfter(this.organizationId, this.executionId, this.lastSequence)) {
          if (earlier.sequence === undefined || earlier.sequence >= event.sequence) break;
          this.send(earlier);
        }
      }
      if (event.sequence <= this.lastSequence) return;
      this.lastSequence = event.sequence;
    }

    const kind = data['kind'];
    if (typeof kind === 'string') {
      const mapped = mapHubKindToFrame(kind, data, event.timestamp);
      if (mapped) {
        this.inner.send({
          type: mapped.type,
          data: { event: mapped.event, ...mapped.data },
          timestamp: mapped.timestamp,
          ...(event.sequence === undefined ? {} : { sequence: event.sequence }),
        });
        if (mapped.event === 'execution_complete') {
          this.sendDone();
        }
        return;
      }
    }
    this.inner.send(event);
  }

  /**
   * Send an `error` frame saying why the run was refused before it was
   * queued (a precondition that did not pass, a quota, a full queue), with
   * the same `code` and fields as the 409 or 429 a non-streaming request
   * gets. The caller then sends `done` and closes the stream.
   */
  sendRefusal(refusal: { code: string; message: string } & Record<string, unknown>): void {
    if (this.closed || this.completionFired) return;
    const event: StreamEventName = 'run_refused';
    this.inner.send({ type: 'error', data: { event, ...refusal }, timestamp: new Date().toISOString() });
  }

  /** Send the final `done` frame, after any of the run's stored events not yet sent. */
  sendDone(): void {
    if (this.closed || this.completionFired) return;
    if (this.log) {
      for (const event of this.log.reader.listAfter(this.organizationId, this.executionId, this.lastSequence)) {
        if (this.completionFired) break;
        this.send(event);
      }
      if (this.completionFired) return;
    }
    this.completionFired = true;
    this.inner.send({
      type: 'complete',
      data: { event: 'done' },
      timestamp: new Date().toISOString(),
    });
    this.log?.onDone?.();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.poller) clearInterval(this.poller);
    this.hub.unsubscribe(this.organizationId, this);
    this.inner.close();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mapHubKindToFrame(
  kind: string,
  data: Record<string, unknown>,
  timestamp: string,
): { event: StreamEventName; type: SseEventType; data: Record<string, unknown>; timestamp: string } | null {
  switch (kind) {
    case 'execution_start':
      return { event: 'execution_start', type: 'status', data, timestamp };
    case 'node_start':
      return { event: 'node_start', type: 'status', data, timestamp };
    case 'node_complete':
      return { event: 'node_complete', type: 'progress', data, timestamp };
    case 'node_failed':
      return { event: 'node_failed', type: 'error', data, timestamp };
    case 'node_skipped':
      return { event: 'node_skipped', type: 'status', data, timestamp };
    case 'redteam_blocked':
      return { event: 'redteam_blocked', type: 'error', data, timestamp };
    case 'cost_cap_blocked':
      return { event: 'cost_cap_blocked', type: 'error', data, timestamp };
    case 'execution_complete':
      return { event: 'execution_complete', type: 'complete', data, timestamp };
    default:
      return null;
  }
}