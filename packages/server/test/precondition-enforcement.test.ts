import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditChain } from '../src/audit/chain.js';
import { ExecutionService } from '../src/application/execution-service.js';
import { ExecutionReplayService } from '../src/application/execution-replay-service.js';
import { PreconditionFailedError, PreconditionGate, type PreconditionCheck } from '../src/application/precondition-gate.js';
import { runCommand } from '../src/preconditions/command-runner.js';
import { ExecutableAllowList } from '../src/preconditions/executables.js';
import { ExecutionRepo } from '../src/repos/execution.js';
import { PreconditionRepo } from '../src/repos/precondition.js';
import { registerExecutionRoutes } from '../src/routes/execution.js';
import { SseHub } from '../src/sse/hub.js';
import { buildLeafManifest } from './helpers/manifest.js';
import { startManifestRunQueue, type ManifestRunQueueHarness } from './helpers/manifest-run-queue.js';
import { asMember, buildEnforcedTestDb, memberApp, seedOrg, type SeededOrg } from './helpers/member-app.js';

const TRUE = '/usr/bin/true';
const FALSE = '/usr/bin/false';
const VERSION_ID = 'version-1';
const MANIFEST_HASH = 'hash-1';

const COMPLETED_TRACE = {
  executionId: 'execution-1',
  manifestHash: MANIFEST_HASH,
  status: 'completed' as const,
  startedAt: '2026-01-01T00:00:00.000Z',
  endedAt: '2026-01-01T00:00:01.000Z',
  nodeResults: { node: { output: 'done' } },
  totalCost: 0.01,
  totalLatencyMs: 10,
  totalTokens: 12,
};

/**
 * Preconditions are enforced on every path that starts model work for a
 * capability: a run (answered or followed), its attempts on a worker, and a
 * replay. A precondition that does not pass refuses the invocation with
 * `PRECONDITION_FAILED`, before any trace or model call. The checks run real
 * programs (`/usr/bin/true`, `/usr/bin/false`) through the real runner.
 */
describe('precondition enforcement', () => {
  let db: Database.Database;
  let org: SeededOrg;
  let preconditions: PreconditionRepo;
  let harness: ManifestRunQueueHarness<ExecutionService>;
  let app: FastifyInstance | undefined;
  const model = { execute: vi.fn<(...args: unknown[]) => Promise<unknown>>() };
  const traces = { startRun: vi.fn(() => ({ id: 'trace-1' })), finalize: vi.fn() };

  const add = (name: string, argv: string[]) => preconditions.createInOrg({ capabilityId: org.capabilityId, name, argv }, org.orgId)!;
  const checksAudited = () => (db.prepare(`SELECT COUNT(*) AS count FROM audit_entries WHERE action = 'precondition.check'`).get() as { count: number }).count;
  const jobCount = () => (db.prepare('SELECT COUNT(*) AS count FROM execution_jobs').get() as { count: number }).count;
  const options = () => ({ executionId: crypto.randomUUID(), inputs: {}, environment: 'prod', actorId: 'u-1' });

  beforeEach(() => {
    db = buildEnforcedTestDb();
    org = seedOrg(db, 1);
    db.prepare(`INSERT INTO capability_versions (id, capability_id, version, created_at) VALUES (?, ?, 1, '2026-01-01T00:00:00.000Z')`).run(VERSION_ID, org.capabilityId);
    preconditions = new PreconditionRepo(db);
    model.execute.mockReset().mockResolvedValue(COMPLETED_TRACE);
    traces.startRun.mockClear();
    const gate = new PreconditionGate({ store: preconditions, audit: new AuditChain(db), run: runCommand, executables: ExecutableAllowList.of([TRUE, FALSE]) });
    harness = startManifestRunQueue(db, (queue) => new ExecutionService(
      { findByHashInOrg: () => buildLeafManifest() },
      { findActiveByManifestHashInOrg: () => [{ id: 'release-1', canaryPercent: 0, capabilityVersionId: VERSION_ID }] },
      traces,
      { create: vi.fn() },
      model,
      () => 'release-1',
      queue,
      undefined,
      undefined,
      undefined,
      undefined,
      gate,
    ));
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    await harness.stop();
    db.close();
  });

  it('runs a capability whose preconditions pass, starting each program once for the run and its attempt', async () => {
    add('ready', [TRUE]);

    const result = await harness.service.run(MANIFEST_HASH, org.orgId, options());

    expect(result).toMatchObject({ kind: 'success' });
    expect(model.execute).toHaveBeenCalledTimes(1);
    expect(checksAudited()).toBe(1);
  });

  it('refuses a run whose precondition fails before anything is queued, traced or sent to a model', async () => {
    const down = add('db reachable', [FALSE]);

    const refusal = await harness.service.run(MANIFEST_HASH, org.orgId, options()).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(PreconditionFailedError);
    expect(refusal).toMatchObject({ precondition: { id: down.id, name: 'db reachable' }, check: { outcome: 'failed', exitCode: 1 } });
    expect(jobCount()).toBe(0);
    expect(traces.startRun).not.toHaveBeenCalled();
    expect(model.execute).not.toHaveBeenCalled();
    expect(preconditions.findByIdInOrg(down.id, org.orgId)?.lastCheck?.outcome).toBe('failed');
    expect(checksAudited()).toBe(1);
  });

  it('answers POST /api/executions with 409 PRECONDITION_FAILED naming the precondition', async () => {
    const down = add('db reachable', [FALSE]);
    app = await memberApp((instance) => registerExecutionRoutes(instance, {
      executionRepo: new ExecutionRepo(db),
      executionService: harness.service,
      replayService: harness.replays,
      manifestRuns: harness.manifestRuns,
    }));

    for (const headers of [asMember(org.orgId, 'editor'), { ...asMember(org.orgId, 'editor'), prefer: 'respond-async' }]) {
      const response = await app.inject({ method: 'POST', url: '/api/executions', headers, payload: { manifestHash: MANIFEST_HASH, inputs: {} } });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({
        error: {
          code: 'PRECONDITION_FAILED',
          message: 'precondition "db reachable" did not pass: exited with code 1',
          precondition: { id: down.id, name: 'db reachable', outcome: 'failed', checkedAt: expect.any(String) },
        },
      });
    }
    expect(jobCount()).toBe(0);
    expect(model.execute).not.toHaveBeenCalled();
  });

  it('tells a streaming caller which precondition refused the run in an error event before the stream ends', async () => {
    const down = add('db reachable', [FALSE]);
    app = await memberApp((instance) => registerExecutionRoutes(instance, {
      executionRepo: new ExecutionRepo(db),
      executionService: harness.service,
      replayService: harness.replays,
      manifestRuns: harness.manifestRuns,
      sseHub: new SseHub(),
    }));

    const response = await app.inject({
      method: 'POST', url: '/api/executions',
      headers: { ...asMember(org.orgId, 'editor'), accept: 'text/event-stream' },
      payload: { manifestHash: MANIFEST_HASH, inputs: {} },
    });

    expect(response.headers['content-type']).toBe('text/event-stream');
    const frames = response.body.split('\n\n').filter((block) => block.trim() !== '').map((block) => ({
      event: /^event: (.*)$/m.exec(block)?.[1],
      data: JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? 'null') as { data: Record<string, unknown> },
    }));
    expect(frames.map((frame) => frame.event)).toEqual(['error', 'complete']);
    expect(frames[0]!.data.data).toEqual({
      event: 'run_refused',
      code: 'PRECONDITION_FAILED',
      message: 'precondition "db reachable" did not pass: exited with code 1',
      precondition: { id: down.id, name: 'db reachable', outcome: 'failed', checkedAt: expect.any(String) },
    });
    expect(frames[1]!.data.data).toEqual({ event: 'done' });
    expect(jobCount()).toBe(0);
    expect(model.execute).not.toHaveBeenCalled();
  });

  it('stops an attempt already queued when its precondition fails by the time a worker takes it', async () => {
    add('db reachable', [FALSE]);

    const job = harness.durable.submitManifestRun({
      organizationId: org.orgId,
      executionId: crypto.randomUUID(),
      actorId: 'u-1',
      manifestRun: { manifestHash: MANIFEST_HASH, environment: 'prod', releaseId: 'release-1', preview: false, traceId: null, capabilityVersionId: VERSION_ID },
      inputs: {},
    });
    const ended = await harness.durable.waitForEnd(org.orgId, job.id);

    expect(ended).toMatchObject({ state: 'failed', error: expect.stringMatching(/^PRECONDITION_FAILED: precondition "db reachable" did not pass/) });
    expect(traces.startRun).not.toHaveBeenCalled();
    expect(model.execute).not.toHaveBeenCalled();
  });
});

describe('replay precondition enforcement', () => {
  it('refuses a replay whose capability\'s precondition fails, queueing nothing', async () => {
    const refusal = new PreconditionFailedError({ id: 'p-1', name: 'db reachable' }, { outcome: 'failed', checkedAt: '2026-12-01T00:00:00.000Z', detail: 'exited with code 1', exitCode: 1, durationMs: 2 });
    const gate: PreconditionCheck = { assertSatisfied: vi.fn(async () => { throw refusal; }) };
    const queue = { submitManifestRun: vi.fn(), findLatestByExclusiveKey: vi.fn(), waitForEnd: vi.fn() };
    const replays = new ExecutionReplayService(
      {
        findByIdInOrg: vi.fn(),
        findReplayContextInOrg: vi.fn(() => ({ execution: { id: 'e-1', capabilityVersionId: VERSION_ID, environment: 'prod' } as never, manifestHash: MANIFEST_HASH, parsedInputs: {} })),
        findReplayOfRun: vi.fn(),
        recordReplay: vi.fn(),
        incrementReplayCount: vi.fn(),
      },
      { findByHashInOrg: () => buildLeafManifest() },
      queue,
      { viewOf: vi.fn() },
      gate,
    );

    await expect(replays.start('e-1', 'org-1', 'u-1')).rejects.toBe(refusal);

    expect(gate.assertSatisfied).toHaveBeenCalledWith({ organizationId: 'org-1', capabilityVersionId: VERSION_ID, actorId: 'u-1' });
    expect(queue.submitManifestRun).not.toHaveBeenCalled();
  });
});
