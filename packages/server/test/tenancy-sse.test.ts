import { describe, it, expect, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { SseClient, SseEvent } from '@promptsheon/shared';
import { SseHub } from '../src/sse/hub.js';
import { ExecutionSseStreamer } from '../src/sse/streamer.js';
import { registerSseRoutes } from '../src/routes/sse.js';
import { testOrgContext } from './helpers/org-context.js';

class RecordingClient implements SseClient {
  readonly events: SseEvent[] = [];
  constructor(readonly id: string) {}
  send(event: SseEvent): void { this.events.push(event); }
  close(): void { /* nothing to release */ }
}

/** The event shape ManifestGraphExecutor emits: the execution id lives only inside `data`. */
function executorEvent(executionId: string, kind = 'node_start'): SseEvent {
  return { type: 'status', data: { kind, executionId, nodeId: 'n1' }, timestamp: '2026-01-01T00:00:00Z' };
}

function replySink() {
  const chunks: string[] = [];
  return {
    raw: {
      writeHead: () => undefined,
      flushHeaders: () => undefined,
      write: (chunk: string) => { chunks.push(chunk); return true; },
      end: () => undefined,
    },
    text: () => chunks.join(''),
  };
}

describe('SseHub tenancy', () => {
  let hub: SseHub;
  afterEach(() => hub.destroy());

  it('delivers an organization\'s events only to that organization\'s subscribers', () => {
    hub = new SseHub();
    const a = new RecordingClient('a');
    const b = new RecordingClient('b');
    hub.subscribe('org-a', a);
    hub.subscribe('org-b', b);

    hub.broadcast(executorEvent('exec-a'), 'org-a');

    expect(a.events).toHaveLength(1);
    expect(b.events).toHaveLength(0);
  });

  it('drops events that do not name an organization', () => {
    hub = new SseHub();
    const a = new RecordingClient('a');
    hub.subscribe('org-a', a);

    hub.broadcast(executorEvent('exec-a'));

    expect(a.events).toHaveLength(0);
  });
});

describe('ExecutionSseStreamer tenancy', () => {
  let hub: SseHub;
  afterEach(() => hub.destroy());

  it('writes only its own execution\'s events when the id is carried in data', () => {
    hub = new SseHub();
    const sink = replySink();
    const streamer = new ExecutionSseStreamer(sink as never, hub, 'org-a', 'exec-a');
    streamer.open();

    hub.broadcast(executorEvent('exec-other'), 'org-a');
    hub.broadcast(executorEvent('exec-a', 'node_complete'), 'org-a');
    streamer.close();

    expect(sink.text()).not.toContain('exec-other');
    expect(sink.text()).toContain('node_complete');
  });

  it('never receives another organization\'s event for the same execution id', () => {
    hub = new SseHub();
    const sink = replySink();
    const streamer = new ExecutionSseStreamer(sink as never, hub, 'org-a', 'exec-a');
    streamer.open();

    hub.broadcast(executorEvent('exec-a', 'node_failed'), 'org-b');
    streamer.close();

    expect(sink.text()).not.toContain('node_failed');
  });
});

describe('GET /api/events/:channel tenancy', () => {
  let app: FastifyInstance;
  let hub: SseHub;

  afterEach(async () => {
    hub.destroy();
    await app.close();
  });

  async function start(orgId: string | undefined): Promise<string> {
    hub = new SseHub();
    app = Fastify({ logger: false });
    app.addHook('preHandler', async (request) => {
      if (orgId) request.orgContext = testOrgContext(orgId);
    });
    registerSseRoutes(app, hub);
    return app.listen({ host: '127.0.0.1', port: 0 });
  }

  it('refuses another organization\'s channel', async () => {
    const address = await start('org-a');
    const response = await fetch(`${address}/api/events/org:org-b`);
    expect(response.status).toBe(404);
    expect(hub.getClientCount('org-b')).toBe(0);
  });

  it('refuses a subscription without an organization', async () => {
    const address = await start(undefined);
    const response = await fetch(`${address}/api/events/org:org-a`);
    expect(response.status).toBe(401);
  });

  it('subscribes the caller to its own organization\'s events', async () => {
    const address = await start('org-a');
    const controller = new AbortController();
    const response = await fetch(`${address}/api/events/org:org-a`, { signal: controller.signal });
    expect(response.status).toBe(200);
    expect(hub.getClientCount('org-a')).toBe(1);
    controller.abort();
  });
});
