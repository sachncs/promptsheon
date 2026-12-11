import type { SseClient, SseEvent } from '@promptsheon/shared';

const HEARTBEAT_INTERVAL_MS = 30_000;

/** Where the hub records each run's events, so streams in any process can read them. */
export interface RunEventJournal {
  /** Store `event` for the organization's run and return its sequence number. */
  append(organizationId: string, runId: string, event: SseEvent): number;
}

/** What a hub does besides delivering to its own subscribers. */
export interface SseHubOptions {
  journal?: RunEventJournal;
  /** Called when the journal cannot store an event; the event is still delivered here. */
  onJournalError?: (error: unknown, event: SseEvent) => void;
}

/**
 * Organization-scoped publish/subscribe hub for SSE clients.
 *
 * Every subscriber belongs to exactly one organization and receives only the
 * events published for that organization. An event published without an
 * organization is dropped: no tenant can be proven for it, so delivering it
 * anywhere could leak one organization's execution data to another.
 * Heartbeats carry no data and go to every subscriber.
 *
 * Runs a heartbeat timer, so call `destroy` to release it.
 */
export class SseHub {
  private readonly subscribers = new Map<string, Set<SseClient>>();
  private readonly heartbeatInterval: NodeJS.Timeout;

  constructor(private readonly options: SseHubOptions = {}) {
    this.heartbeatInterval = setInterval(() => this.sendHeartbeat(), HEARTBEAT_INTERVAL_MS);
  }

  /** Adds `client` to the subscribers of `organizationId`. */
  subscribe(organizationId: string, client: SseClient): void {
    let clients = this.subscribers.get(organizationId);
    if (!clients) {
      clients = new Set();
      this.subscribers.set(organizationId, clients);
    }
    clients.add(client);
  }

  /** Removes `client` from the subscribers of `organizationId`. */
  unsubscribe(organizationId: string, client: SseClient): void {
    const clients = this.subscribers.get(organizationId);
    if (!clients) return;
    clients.delete(client);
    if (clients.size === 0) this.subscribers.delete(organizationId);
  }

  /**
   * Delivers `event` to the subscribers of `organizationId`. An event without
   * an organization is dropped rather than broadcast. With a journal, an
   * event that names a run is stored first and delivered with its sequence.
   */
  broadcast(event: SseEvent, organizationId?: string): void {
    if (!organizationId) return;
    const delivered = this.journaled(event, organizationId);
    for (const client of this.subscribers.get(organizationId) ?? []) {
      client.send(delivered);
    }
  }

  private journaled(event: SseEvent, organizationId: string): SseEvent {
    const runId = runIdOf(event);
    if (!this.options.journal || runId === undefined) return event;
    try {
      return { ...event, sequence: this.options.journal.append(organizationId, runId, event) };
    } catch (error) {
      this.options.onJournalError?.(error, event);
      return event;
    }
  }

  /** Number of subscribers of `organizationId`, or of every organization when omitted. */
  getClientCount(organizationId?: string): number {
    if (organizationId) return this.subscribers.get(organizationId)?.size ?? 0;
    let total = 0;
    for (const clients of this.subscribers.values()) total += clients.size;
    return total;
  }

  /** Stops the heartbeat and closes every subscriber. */
  destroy(): void {
    clearInterval(this.heartbeatInterval);
    for (const clients of this.subscribers.values()) {
      for (const client of clients) client.close();
    }
    this.subscribers.clear();
  }

  private sendHeartbeat(): void {
    const heartbeat: SseEvent = { type: 'heartbeat', data: {}, timestamp: new Date().toISOString() };
    for (const clients of this.subscribers.values()) {
      for (const client of clients) client.send(heartbeat);
    }
  }
}

/** The run an event belongs to: the executor carries it inside `data`; other emitters set it on the event. */
export function runIdOf(event: SseEvent): string | undefined {
  if (event.executionId) return event.executionId;
  const data = event.data;
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined;
  const fromData = (data as Record<string, unknown>)['executionId'];
  return typeof fromData === 'string' ? fromData : undefined;
}
