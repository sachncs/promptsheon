import type { SseClient, SseEvent, SseEventType } from '@promptsheon/shared';
import type { FastifyReply } from 'fastify';
import { SseHub } from './hub.js';
import { SseServerClient } from './client.js';

type StreamEventName =
  | 'execution_start'
  | 'node_start'
  | 'node_complete'
  | 'node_failed'
  | 'redteam_blocked'
  | 'cost_cap_blocked'
  | 'execution_complete'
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

  constructor(
    private reply: FastifyReply,
    private hub: SseHub,
    private organizationId: string,
    private executionId: string,
  ) {
    this.id = `streamer:${executionId}`;
    this.inner = new SseServerClient(reply, this.id);
  }

  open(): void {
    if (this.closed) return;
    this.hub.subscribe(this.organizationId, this);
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
    if (executionIdOf(event, data) !== this.executionId) return;

    const kind = data['kind'];
    if (typeof kind === 'string') {
      const mapped = mapHubKindToFrame(kind, data, event.timestamp);
      if (mapped) {
        this.inner.send({
          type: mapped.type,
          data: { event: mapped.event, ...mapped.data },
          timestamp: mapped.timestamp,
        });
        if (mapped.event === 'execution_complete') {
          this.sendDone();
        }
        return;
      }
    }
    this.inner.send(event);
  }

  sendDone(): void {
    if (this.closed || this.completionFired) return;
    this.completionFired = true;
    this.inner.send({
      type: 'complete',
      data: { event: 'done' },
      timestamp: new Date().toISOString(),
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.hub.unsubscribe(this.organizationId, this);
    this.inner.close();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The executor carries the execution id inside `data`; other emitters may set it on the event. */
function executionIdOf(event: SseEvent, data: Record<string, unknown>): string | undefined {
  if (event.executionId) return event.executionId;
  const fromData = data['executionId'];
  return typeof fromData === 'string' ? fromData : undefined;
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