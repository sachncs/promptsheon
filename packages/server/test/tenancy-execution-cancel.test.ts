import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AddressInfo } from 'node:net';
import type Database from 'better-sqlite3';
import type { Manifest } from '@promptsheon/shared';
import { registerExecutionRoutes } from '../src/routes/execution.js';
import { ExecutionService, type ExecutionRunner } from '../src/application/execution-service.js';
import { startManifestRunQueue, type ManifestRunQueueHarness } from './helpers/manifest-run-queue.js';
import { ExecutionReplayService } from '../src/application/execution-replay-service.js';
import { ExecutionRepo } from '../src/repos/execution.js';
import { ManifestRepo } from '../src/repos/manifest.js';
import { TraceRepo } from '../src/repos/trace.js';
import { buildTestDb } from './helpers/db.js';
import { buildLeafManifest, storeManifest } from './helpers/manifest.js';
import { testOrgContext } from './helpers/org-context.js';

const RUN_MS = 300;

/** A runner that does real asynchronous work and reports whether its run signal fired. */
class SlowRunner implements ExecutionRunner {
  aborted: Promise<void>;
  private markAborted: () => void = () => undefined;
  sawAbort = false;

  constructor() {
    this.aborted = new Promise((resolve) => { this.markAborted = resolve; });
  }

  async execute(manifestHash: string, _manifest: Manifest, options: { executionId: string; signal?: AbortSignal }) {
    const startedAt = new Date().toISOString();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, RUN_MS);
      options.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        this.sawAbort = true;
        this.markAborted();
        resolve();
      }, { once: true });
    });
    return {
      executionId: options.executionId,
      manifestHash,
      status: this.sawAbort ? 'cancelled' as const : 'completed' as const,
      startedAt,
      endedAt: new Date().toISOString(),
      nodeResults: {},
      totalCost: 0,
      totalLatencyMs: RUN_MS,
      totalTokens: 0,
    };
  }
}

function seedOrganization(db: Database.Database): void {
  db.prepare("INSERT OR IGNORE INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org-a', 'org-a', 'org-a', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')").run();
  db.prepare(`INSERT INTO workspaces (id, org_id, name, organization, created_at, updated_at)
              VALUES ('ws1', 'org-a', 'WS', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
  db.prepare(`INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at)
              VALUES ('proj1', 'ws1', 'P', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
  db.prepare(`INSERT INTO capabilities (id, project_id, name, description, created_at, updated_at)
              VALUES ('cap1', 'proj1', 'C', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`).run();
}

describe('synchronous POST /api/executions over a real socket', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let runner: SlowRunner;
  let url: string;
  let hash: string;
  let runQueue: ManifestRunQueueHarness<ExecutionService>;

  beforeEach(async () => {
    db = buildTestDb();
    seedOrganization(db);
    const manifestRepo = new ManifestRepo(db);
    hash = storeManifest(manifestRepo, buildLeafManifest(), 'org-a', { createdBy: 'alice' });
    const executionRepo = new ExecutionRepo(db);
    const traceRepo = new TraceRepo(db);
    runner = new SlowRunner();
    runQueue = startManifestRunQueue(db, (queue) => new ExecutionService(
      manifestRepo,
      { findActiveByManifestHashInOrg: () => [{ id: 'rel-1', canaryPercent: 0 }] },
      traceRepo,
      executionRepo,
      runner,
      () => 'rel-1',
      queue,
    ));
    app = Fastify({ logger: false });
    app.addHook('preHandler', async (request) => { request.orgContext = testOrgContext('org-a'); });
    registerExecutionRoutes(app, {
      executionRepo,
      executionService: runQueue.service,
      replayService: new ExecutionReplayService(executionRepo, manifestRepo, traceRepo, runner),
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/executions`;
  });

  afterEach(async () => {
    await app.close();
    await runQueue.stop();
    db.close();
  });

  it('is not cancelled once the request body has been read', async () => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ manifestHash: hash, inputs: { input: 'hello' } }),
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { status: string };
    expect(runner.sawAbort).toBe(false);
    expect(body.status).toBe('completed');
  });

  it('cancels the run when the client disconnects before the response', async () => {
    const client = new AbortController();
    const request = fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ manifestHash: hash, inputs: { input: 'hello' } }),
      signal: client.signal,
    }).catch(() => undefined);
    setTimeout(() => client.abort(), 50);
    await request;
    await runner.aborted;
    expect(runner.sawAbort).toBe(true);
  });
});
