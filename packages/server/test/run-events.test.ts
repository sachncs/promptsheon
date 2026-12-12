import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AddressInfo } from 'node:net';
import type { SseEvent } from '@promptsheon/shared';
import { RunEventRepo } from '../src/repos/run-event.js';
import { ExecutionJobRepo } from '../src/repos/execution-job.js';
import { SseHub } from '../src/sse/hub.js';
import { ExecutionSseStreamer } from '../src/sse/streamer.js';
import { registerExecutionRoutes } from '../src/routes/execution.js';
import type { ExecutionService } from '../src/application/execution-service.js';
import type { ExecutionReplayService } from '../src/application/execution-replay-service.js';
import type { ManifestRunService } from '../src/application/manifest-run-service.js';
import { ExecutionRepo } from '../src/repos/execution.js';
import { buildTestDb } from './helpers/db.js';

const nodeEvent = (executionId: string, kind: string, nodeId = 'a'): SseEvent => ({
  type: 'status',
  data: { kind, executionId, nodeId },
  timestamp: '2026-01-01T00:00:00.000Z',
});

function replySink() {
  const chunks: string[] = [];
  let ended = false;
  return {
    raw: {
      writeHead: () => undefined,
      flushHeaders: () => undefined,
      write: (chunk: string) => { chunks.push(chunk); return true; },
      end: () => { ended = true; },
      on: () => undefined,
    },
    text: () => chunks.join(''),
    ids: () => [...chunks.join('').matchAll(/^id: (\S+)$/gm)].map((match) => match[1]),
    ended: () => ended,
  };
}

let db: Database.Database;
let events: RunEventRepo;

beforeEach(() => {
  db = buildTestDb();
  for (const org of ['org-a', 'org-b']) {
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, '2026-01-01', '2026-01-01')").run(org, org, org);
  }
  events = new RunEventRepo(db);
});

afterEach(() => db.close());

describe('RunEventRepo', () => {
  it('numbers each run\'s events from 1 per organization and reads them back in order', () => {
    expect(events.append('org-a', 'run-1', nodeEvent('run-1', 'node_start'))).toBe(1);
    expect(events.append('org-a', 'run-1', nodeEvent('run-1', 'node_complete'))).toBe(2);
    // The same run id in another organization is another run.
    expect(events.append('org-b', 'run-1', nodeEvent('run-1', 'node_start'))).toBe(1);

    expect(events.listAfter('org-a', 'run-1', 0).map((event) => [event.sequence, (event.data as { kind: string }).kind]))
      .toEqual([[1, 'node_start'], [2, 'node_complete']]);
    expect(events.listAfter('org-a', 'run-1', 1).map((event) => event.sequence)).toEqual([2]);
    expect(events.listAfter('org-b', 'run-1', 0)).toHaveLength(1);
    expect(events.listAfter('org-b', 'run-2', 0)).toEqual([]);
  });

  it('prunes events written before the cutoff', () => {
    events.append('org-a', 'run-1', nodeEvent('run-1', 'node_start'));
    expect(events.pruneBefore(new Date(Date.now() - 60_000))).toBe(0);
    expect(events.pruneBefore(new Date(Date.now() + 60_000))).toBe(1);
    expect(events.listAfter('org-a', 'run-1', 0)).toEqual([]);
  });
});

describe('SseHub run-event journal', () => {
  it('journals events that name a run and delivers them with their sequence', () => {
    const hub = new SseHub({ journal: events });
    const received: SseEvent[] = [];
    hub.subscribe('org-a', { id: 'c', send: (event) => received.push(event), close: () => undefined });

    hub.broadcast(nodeEvent('run-1', 'node_start'), 'org-a');
    hub.broadcast({ type: 'alert', data: { message: 'no run' }, timestamp: 't' }, 'org-a');
    hub.destroy();

    expect(received.map((event) => event.sequence)).toEqual([1, undefined]);
    expect(events.listAfter('org-a', 'run-1', 0)).toHaveLength(1);
  });

  it('still delivers an event the journal cannot store, and reports the failure', () => {
    const failures: unknown[] = [];
    const hub = new SseHub({
      journal: { append: () => { throw new Error('disk full'); } },
      onJournalError: (error) => failures.push(error),
    });
    const received: SseEvent[] = [];
    hub.subscribe('org-a', { id: 'c', send: (event) => received.push(event), close: () => undefined });

    hub.broadcast(nodeEvent('run-1', 'node_start'), 'org-a');
    hub.destroy();

    expect(received).toHaveLength(1);
    expect(failures).toHaveLength(1);
  });
});

describe('ExecutionSseStreamer with a run-event log', () => {
  it('streams events another process journaled, each once, and ends after the run completes', async () => {
    // The run executes "elsewhere": its hub journals to the shared database but has no local subscribers.
    const remote = new SseHub({ journal: events });
    const local = new SseHub({ journal: events });
    const sink = replySink();
    const streamer = new ExecutionSseStreamer(sink as never, local, 'org-a', 'run-1', { reader: events, pollMs: 5 });
    streamer.open();

    remote.broadcast(nodeEvent('run-1', 'node_start'), 'org-a');
    // An event this process broadcasts arrives through the hub and the log; it is written once.
    local.broadcast(nodeEvent('run-1', 'node_complete'), 'org-a');
    remote.broadcast({ type: 'complete', data: { kind: 'execution_complete', executionId: 'run-1' }, timestamp: 't' }, 'org-a');
    for (let attempt = 0; attempt < 100 && !sink.text().includes('"event":"done"'); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    streamer.close();
    remote.destroy();
    local.destroy();

    // Three run events, each once, in order, then the final frame.
    expect(sink.ids()).toHaveLength(4);
    expect(sink.ids().slice(0, 3)).toEqual(['1', '2', '3']);
    expect(sink.text()).toContain('"event":"done"');
  });
});

describe('GET /api/executions/:id/events', () => {
  let app: FastifyInstance;
  let hub: SseHub;
  let jobs: ExecutionJobRepo;
  let caller: string;

  beforeEach(async () => {
    hub = new SseHub({ journal: events });
    jobs = new ExecutionJobRepo(db);
    caller = 'org-a';
    jobs.enqueue({
      id: 'run-1',
      organizationId: 'org-a',
      manifestRun: { manifestHash: 'h', environment: 'prod', releaseId: null, preview: true, traceId: null },
      inputHash: 'i'.repeat(64),
      inputJson: '{}',
      idempotencyKey: 'manifest-run:run-1',
    });
    app = Fastify();
    app.addHook('preHandler', async (request) => {
      request.orgContext = { userId: 'u', orgId: caller, role: 'admin' };
    });
    registerExecutionRoutes(app, {
      executionRepo: new ExecutionRepo(db),
      executionService: {} as ExecutionService,
      replayService: {} as ExecutionReplayService,
      manifestRuns: {} as ManifestRunService,
      sseHub: hub,
      runs: { events, find: (organizationId, id) => {
        try { return jobs.get(organizationId, id); } catch { return null; }
      } },
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
  });

  afterEach(async () => {
    await app.close();
    hub.destroy();
  });

  const url = (id: string) => `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/executions/${id}/events`;

  it('replays a finished run after Last-Event-ID and ends the stream', async () => {
    hub.broadcast(nodeEvent('run-1', 'node_start'), 'org-a');
    hub.broadcast(nodeEvent('run-1', 'node_complete'), 'org-a');
    hub.broadcast({ type: 'complete', data: { kind: 'execution_complete', executionId: 'run-1' }, timestamp: 't' }, 'org-a');
    jobs.claimNext('w', 60_000);
    jobs.transition('org-a', 'run-1', 'running', 'completed', { resultJson: '{}' });

    const response = await fetch(url('run-1'), { headers: { 'last-event-id': '1' } });
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect([...body.matchAll(/^id: (\S+)$/gm)].map((match) => match[1]).slice(0, 2)).toEqual(['2', '3']);
    expect(body).not.toContain('node_start');
    expect(body).toContain('"event":"done"');
  });

  it('ends the stream of a run that died without a completion event', async () => {
    hub.broadcast(nodeEvent('run-1', 'node_start'), 'org-a');
    jobs.claimNext('w', 60_000);
    jobs.transition('org-a', 'run-1', 'running', 'failed', { error: 'worker lease expired after maximum attempts' });

    const body = await (await fetch(url('run-1'))).text();

    expect(body).toContain('node_start');
    expect(body).toContain('"event":"done"');
  });

  it('answers 404 for another organization\'s run', async () => {
    caller = 'org-b';
    const response = await fetch(url('run-1'));
    expect(response.status).toBe(404);
    await response.text();
  });
});
