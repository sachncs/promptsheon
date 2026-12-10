import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify, { type FastifyInstance } from 'fastify';
import { Agent } from '@strands-agents/sdk';
import { ManifestGraphExecutor } from '../src/agents/executor/executor.js';
import { SseHub } from '../src/sse/hub.js';
import { SnapshotStore } from '../src/snapshots/store.js';
import { liveAgentLookup, registerSnapshotRoutes } from '../src/routes/snapshots.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import type { OrgContext } from '../src/middleware/org-context.js';
import { buildTestConfig } from './helpers/config.js';
import { buildManifest, buildSubCapability } from './helpers/manifest.js';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { claudeModel, startClaude } from './helpers/claude.js';
import { testOrgContext } from './helpers/org-context.js';

/** Claude holds its answer this long, so the node is still in flight while the test inspects it; the run is aborted afterwards. */
const IN_FLIGHT_MS = 30_000;

describe('live agents of running executions across organizations', () => {
  let hub: SseHub;
  let executor: ManifestGraphExecutor;
  let controller: AbortController;
  let runs: Array<Promise<unknown>>;
  let dir: string;
  let app: FastifyInstance;
  let caller: OrgContext | undefined;
  let store: SnapshotStore;
  let replay: ClaudeReplay;

  beforeEach(async () => {
    hub = new SseHub();
    replay = await startClaude('tenancy-live-agents');
    // Both runs' model calls are held until the endpoint closes, so no answer is ever needed.
    replay.injectFault({ delayMs: IN_FLIGHT_MS });
    replay.injectFault({ delayMs: IN_FLIGHT_MS });
    executor = new ManifestGraphExecutor({
      config: buildTestConfig(),
      hub,
      modelFactory: () => claudeModel(replay),
    });
    controller = new AbortController();
    const manifest = buildManifest([buildSubCapability('n1')]);
    runs = [
      executor.execute('hash', manifest, { executionId: 'exec-a', inputs: {}, organizationId: 'org-a', signal: controller.signal }),
      executor.execute('hash', manifest, { executionId: 'exec-b', inputs: {}, organizationId: 'org-b', signal: controller.signal }),
    ];
    await waitFor(() => executor.getLiveAgent('exec-a', 'n1', 'org-a') !== null && executor.getLiveAgent('exec-b', 'n1', 'org-b') !== null);

    dir = mkdtempSync(join(tmpdir(), 'tenancy-live-agents-'));
    store = new SnapshotStore({ storageDir: dir });
    await store.init();
    app = Fastify({ logger: false });
    registerErrorHandler(app);
    app.addHook('preHandler', async (request) => {
      if (caller) request.orgContext = caller;
    });
    registerSnapshotRoutes(app, { store, getAgent: liveAgentLookup(executor) });
    await app.ready();
  });

  afterEach(async () => {
    caller = undefined;
    controller.abort();
    // The Strands Anthropic model does not abort its HTTP request on cancel,
    // so the held model calls are ended by closing the endpoint.
    await replay.close();
    await Promise.allSettled(runs);
    await app.close();
    hub.destroy();
    rmSync(dir, { recursive: true, force: true });
  });

  it('finds a live agent only within the organization that runs it', () => {
    expect(executor.getLiveAgent('exec-a', 'n1', 'org-a')).not.toBeNull();
    expect(executor.getLiveAgent('exec-a', 'n1', 'org-b')).toBeNull();
    expect(executor.getLiveAgent('exec-b', 'n1', 'org-a')).toBeNull();
  });

  it('refuses to capture or restore into another organization\'s running agent', async () => {
    caller = testOrgContext('org-b', 'admin', 'user-b');
    const ownAgent = new Agent({ id: 'own', systemPrompt: 'org b' });
    const { meta } = await store.capture(ownAgent, 'org-b');

    const capture = await app.inject({ method: 'POST', url: '/api/snapshots', payload: { agentId: 'exec-a:n1' } });
    expect(capture.statusCode).toBe(404);
    const restore = await app.inject({ method: 'POST', url: `/api/snapshots/${meta.id}/restore`, payload: { agentId: 'exec-a:n1' } });
    expect(restore.statusCode).toBe(404);

    const own = await app.inject({ method: 'POST', url: '/api/snapshots', payload: { agentId: 'exec-b:n1' } });
    expect(own.statusCode).toBe(201);
  });
});

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
