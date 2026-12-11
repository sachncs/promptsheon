/** Event types a server-sent stream can carry. */
export type SseEventType =
  | 'log'
  | 'progress'
  | 'status'
  | 'error'
  | 'complete'
  | 'heartbeat'
  | 'alert';

/** A server-sent event with its type, payload, time and optional execution id. */
export interface SseEvent {
  type: SseEventType;
  data: unknown;
  timestamp: string;
  executionId?: string;
  /**
   * Position of the event in its run's stored event log, from 1. Set when the
   * event was journaled; a client resumes after it with `Last-Event-ID`.
   */
  sequence?: number;
}

/** A connected stream consumer that can be sent events and closed. */
export interface SseClient {
  id: string;
  send(event: SseEvent): void;
  close(): void;
}
