import type { SseClient, SseEvent } from '@promptsheon/shared';

const HEARTBEAT_INTERVAL_MS = 30_000;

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

  constructor() {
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
   * an organization is dropped rather than broadcast.
   */
  broadcast(event: SseEvent, organizationId?: string): void {
    if (!organizationId) return;
    for (const client of this.subscribers.get(organizationId) ?? []) {
      client.send(event);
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
