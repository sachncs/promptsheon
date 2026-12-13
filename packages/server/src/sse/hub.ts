import type { SseClient, SseEvent } from '@promptsheon/shared';

const HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * Streams one principal may hold open at once by default: enough for a person's tabs and tools,
 * while one credential cannot pin a meaningful share of the process's file descriptors.
 */
export const DEFAULT_SSE_MAX_CONNECTIONS_PER_PRINCIPAL = 16;

/** Streams the whole process holds open at once by default, well under a 1024 descriptor limit. */
export const DEFAULT_SSE_MAX_CONNECTIONS = 512;

/** How many streams the hub admits at once (`PROMPTSHEON_SSE_MAX_CONNECTIONS*`). */
export interface SseConnectionLimits {
  /** Streams one principal (a user, agent or the development principal) may hold open. */
  perPrincipal: number;
  /** Streams the process holds open across every principal and organization. */
  total: number;
}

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
  /** Connection caps; absent means the defaults above. */
  limits?: SseConnectionLimits;
}

/** Frees a connection slot taken with {@link SseHub.reserveConnection}; calling it again does nothing. */
export type SseConnectionRelease = () => void;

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
  private readonly limits: SseConnectionLimits;
  /** Open connection slots per principal key; a key with none is absent. */
  private readonly openByPrincipal = new Map<string, number>();
  private openTotal = 0;

  constructor(private readonly options: SseHubOptions = {}) {
    this.limits = options.limits ?? { perPrincipal: DEFAULT_SSE_MAX_CONNECTIONS_PER_PRINCIPAL, total: DEFAULT_SSE_MAX_CONNECTIONS };
    this.heartbeatInterval = setInterval(() => this.sendHeartbeat(), HEARTBEAT_INTERVAL_MS);
  }

  /**
   * Takes a connection slot for `principalKey`, or returns undefined when that principal or the
   * whole process already holds its limit of open streams. Take the slot before opening a
   * stream and call the returned release when it closes.
   */
  reserveConnection(principalKey: string): SseConnectionRelease | undefined {
    const held = this.openByPrincipal.get(principalKey) ?? 0;
    if (held >= this.limits.perPrincipal || this.openTotal >= this.limits.total) return undefined;
    this.openByPrincipal.set(principalKey, held + 1);
    this.openTotal += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.openTotal -= 1;
      const remaining = (this.openByPrincipal.get(principalKey) ?? 1) - 1;
      if (remaining > 0) this.openByPrincipal.set(principalKey, remaining);
      else this.openByPrincipal.delete(principalKey);
    };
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
