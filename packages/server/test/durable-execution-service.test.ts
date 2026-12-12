import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentSpecificationSchema, applyMigrations, type MigrationSql } from '@promptsheon/shared';
import { DurableExecutionService, ServerStoppingError } from '../src/application/durable-execution-service.js';
import { ExecutionCheckpointRepo } from '../src/repos/execution-checkpoint.js';
import { ExecutionJobRepo } from '../src/repos/execution-job.js';
import { AsyncEvidenceSink } from '../src/observability/evidence-sink.js';
import { EvidenceRepo, type AppendEvidenceInput } from '../src/repos/evidence.js';
import { TraceRepo } from '../src/repos/trace.js';
import { UserQuotaRepo } from '../src/repos/user-quota.js';
import { NO_REACH, ToolRegistry, type AgentPermissions, type ToolAuthorizer } from '../src/application/execution-ports.js';
import { productionToolPolicy } from './helpers/executor-harness.js';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordingEvidenceWriter } from './helpers/evidence.js';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'shared', 'db', 'migrations');
const migrations: MigrationSql[] = readdirSync(migrationsDir)
  .filter((file) => file.endsWith('.up.sql'))
  .map((file) => ({ version: Number.parseInt(file.split('_')[0] ?? '0', 10), name: file, up: readFileSync(join(migrationsDir, file), 'utf8') }))
  .sort((left, right) => left.version - right.version);

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition was not reached');
}

describe('DurableExecutionService', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, migrations);
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org1', 'One', 'one', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws1', 'Workspace', '', 'org1', '2026-01-01', '2026-01-01')").run();
  });

  afterEach(() => db.close());

  it('converts a stored agent specification into an executable manifest', async () => {
    const agentHash = 'a'.repeat(64);
    const specification = AgentSpecificationSchema.parse({
      role: 'Support assistant',
      objective: 'Answer the supplied input.',
      prompt: { system: 'Be concise.' },
      modelPolicy: { provider: 'anthropic', model: 'claude-haiku-5-5' },
      lifecycle: { owner: 'test-team' },
    });
    let runBudgetUsd: number | undefined;
    let executedManifest: { nodes: Array<{ name: string }>; model: { provider: string; modelId: string }; metadata: Record<string, unknown> } | undefined;
    const service = new DurableExecutionService(
      new ExecutionJobRepo(db),
      { get: async () => ({ hash: agentHash, workspaceId: 'ws1', schemaVersion: '1.0', parentHash: null, author: 'test', changeReason: 'test', status: 'published' as const, createdAt: '2026-01-01', publishedAt: '2026-01-01', specification }) },
      {
        execute: async (_hash, manifest, options) => {
          executedManifest = manifest;
          runBudgetUsd = options.maxCostUsd;
          return { totalTokens: 2, totalCost: 0, totalLatencyMs: 1 };
        },
      },
      new ExecutionCheckpointRepo(db),
    );
    const worker = service.createWorker({ workerId: 'service-test', pollMs: 2, leaseMs: 500, maxBackoffMs: 1, random: () => 0 });
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash, inputs: { input: 'hello' }, idempotencyKey: 'service-test' });
    worker.start();
    await waitFor(() => new ExecutionJobRepo(db).get('org1', job.id).state === 'completed');
    await worker.stop();

    expect(executedManifest).toMatchObject({
      model: { provider: 'anthropic', modelId: 'claude-haiku-5-5' },
      metadata: { agentHash, workspaceId: 'ws1' },
    });
    expect(executedManifest?.nodes[0]?.name).toBe('Support assistant');
    // The specification's cost budget is enforced during the run, not only checked after it.
    expect(runBudgetUsd).toBe(specification.resourceBudget.maxCostUsd);
  });

  it('hands the executor the specification\'s permissions and the organization\'s narrowing check', async () => {
    const agentHash = 'e'.repeat(64);
    const specification = AgentSpecificationSchema.parse({
      role: 'Tool user',
      objective: 'Use one declared tool.',
      prompt: { system: 'Use tools.' },
      modelPolicy: { provider: 'anthropic', model: 'claude-haiku-5-5' },
      permissions: { allowedTools: ['kb_search', 'send_email'] },
      lifecycle: { owner: 'test-team' },
    });
    /** Runs one job and returns the permissions and narrowing check the runner was handed. */
    const handed = async (organizationAuthorizer?: ToolAuthorizer) => {
      let seen: { permissions: unknown; toolAuthorizer: ToolAuthorizer | undefined } | undefined;
      const service = new DurableExecutionService(
        new ExecutionJobRepo(db),
        { get: async () => ({ hash: agentHash, workspaceId: 'ws1', schemaVersion: '1.0', parentHash: null, author: 'test', changeReason: 'test', status: 'published' as const, createdAt: '2026-01-01', publishedAt: '2026-01-01', specification }) },
        {
          execute: async (_hash, _manifest, options) => {
            seen = { permissions: options.permissions, toolAuthorizer: options.toolAuthorizer };
            return { totalTokens: 0, totalCost: 0, totalLatencyMs: 1 };
          },
        },
        new ExecutionCheckpointRepo(db),
        new ToolRegistry(),
        organizationAuthorizer,
      );
      const worker = service.createWorker({ workerId: 'authz-test', pollMs: 2, leaseMs: 500, maxBackoffMs: 1, random: () => 0 });
      const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash, inputs: { input: 'hi' }, idempotencyKey: `authz-${organizationAuthorizer ? 'org' : 'spec'}` });
      worker.start();
      await waitFor(() => new ExecutionJobRepo(db).get('org1', job.id).state === 'completed');
      await worker.stop();
      return seen;
    };

    const permissions: AgentPermissions = { tools: ['kb_search', 'send_email'], network: 'none', filesystem: 'none', secrets: 'none', delegation: false };
    expect(await handed()).toEqual({ permissions, toolAuthorizer: undefined });
    const narrowing: ToolAuthorizer = { authorize: async (tool) => tool !== 'send_email' };
    expect(await handed(narrowing)).toEqual({ permissions, toolAuthorizer: narrowing });
    // Those permissions, decided by the production policy: only the allowed tools, and only within reach.
    const decide = (name: string, reach = NO_REACH) => productionToolPolicy().decide({ organizationId: 'org1', agentId: agentHash, permissions, tool: { name, reach } }).allow;
    expect([decide('kb_search'), decide('send_email'), decide('issue_refund'), decide('kb_search', { ...NO_REACH, network: 'restricted' })]).toEqual([true, true, false, false]);
  });

  it('samples completed traces for asynchronous automatic evaluation', async () => {
    const agentHash = 'c'.repeat(64);
    const specification = AgentSpecificationSchema.parse({
      role: 'Sampled assistant',
      objective: 'Record sampled evaluation.',
      prompt: { system: 'Be concise.' },
      modelPolicy: { provider: 'anthropic', model: 'claude-haiku-5-5' },
      lifecycle: { owner: 'test-team' },
    });
    const evaluated: string[] = [];
    const service = new DurableExecutionService(
      new ExecutionJobRepo(db),
      { get: async () => ({ hash: agentHash, workspaceId: 'ws1', schemaVersion: '1.0', parentHash: null, author: 'test', changeReason: 'test', status: 'published' as const, createdAt: '2026-01-01', publishedAt: '2026-01-01', specification }) },
      { execute: async () => ({ totalTokens: 2, totalCost: 0, totalLatencyMs: 1 }) },
      new ExecutionCheckpointRepo(db),
      undefined,
      undefined,
      undefined,
      new TraceRepo(db),
      undefined,
      { run: async (traceRunId) => { evaluated.push(traceRunId); return 4; } },
      1,
      () => 0,
    );
    const worker = service.createWorker({ workerId: 'auto-eval-test', pollMs: 2, leaseMs: 500, maxBackoffMs: 1, random: () => 0 });
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash, inputs: {}, idempotencyKey: 'auto-eval-test' });
    worker.start();
    await waitFor(() => new ExecutionJobRepo(db).get('org1', job.id).state === 'completed');
    await waitFor(() => evaluated.length === 1);
    await worker.stop();
    expect(evaluated[0]).toBeTruthy();
  });

  it('logs an auto-evaluation failure without failing the job', async () => {
    const agentHash = 'c'.repeat(64);
    const specification = AgentSpecificationSchema.parse({
      role: 'Sampled assistant',
      objective: 'Record sampled evaluation.',
      prompt: { system: 'Be concise.' },
      modelPolicy: { provider: 'anthropic', model: 'claude-haiku-5-5' },
      lifecycle: { owner: 'test-team' },
    });
    const evaluated: string[] = [];
    const warnings: Array<{ data: Record<string, unknown>; message: string }> = [];
    const service = new DurableExecutionService(
      new ExecutionJobRepo(db),
      { get: async () => ({ hash: agentHash, workspaceId: 'ws1', schemaVersion: '1.0', parentHash: null, author: 'test', changeReason: 'test', status: 'published' as const, createdAt: '2026-01-01', publishedAt: '2026-01-01', specification }) },
      { execute: async () => ({ totalTokens: 2, totalCost: 0, totalLatencyMs: 1 }) },
      new ExecutionCheckpointRepo(db),
      undefined,
      undefined,
      undefined,
      new TraceRepo(db),
      undefined,
      { run: async (traceRunId) => { evaluated.push(traceRunId); throw new Error('judge unavailable'); } },
      1,
      () => 0,
      { warn: (data, message) => warnings.push({ data, message }) },
    );
    const worker = service.createWorker({ workerId: 'auto-eval-failure-test', pollMs: 2, leaseMs: 500, maxBackoffMs: 1, random: () => 0 });
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash, inputs: {}, idempotencyKey: 'auto-eval-failure-test' });
    worker.start();
    await waitFor(() => new ExecutionJobRepo(db).get('org1', job.id).state === 'completed');
    await waitFor(() => evaluated.length === 1);
    await worker.stop();
    await waitFor(() => warnings.length === 1);
    expect(warnings[0]).toMatchObject({ message: 'auto-evaluation of a durable execution failed', data: { traceRunId: evaluated[0] } });
  });

  it('flushes execution evidence before marking a job completed', async () => {
    const written: AppendEvidenceInput[] = [];
    const evidence = new AsyncEvidenceSink(recordingEvidenceWriter(written));
    const agentHash = 'b'.repeat(64);
    const specification = AgentSpecificationSchema.parse({
      role: 'Evidence assistant',
      objective: 'Record completion evidence.',
      prompt: { system: 'Be concise.' },
      modelPolicy: { provider: 'anthropic', model: 'claude-haiku-5-5' },
      lifecycle: { owner: 'test-team' },
    });
    const service = new DurableExecutionService(
      new ExecutionJobRepo(db),
      { get: async () => ({ hash: agentHash, workspaceId: 'ws1', schemaVersion: '1.0', parentHash: null, author: 'test', changeReason: 'test', status: 'published' as const, createdAt: '2026-01-01', publishedAt: '2026-01-01', specification }) },
      { execute: async () => ({ totalTokens: 1, totalCost: 0, totalLatencyMs: 1 }) },
      new ExecutionCheckpointRepo(db),
      undefined,
      undefined,
      evidence,
    );
    const worker = service.createWorker({ workerId: 'evidence-test', pollMs: 2, leaseMs: 500, maxBackoffMs: 1, random: () => 0 });
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash, inputs: {}, idempotencyKey: 'evidence-test' });
    worker.start();
    await waitFor(() => new ExecutionJobRepo(db).get('org1', job.id).state === 'completed');
    await worker.stop();

    expect(written.map((record) => record.eventType)).toEqual([
      'execution.started',
      'execution.completed',
      'resource.consumed',
    ]);
  });

  it('fails an execution that would exceed the actor token quota', async () => {
    const traces = new TraceRepo(db);
    const previous = traces.startRun({ organizationId: 'org1', actorId: 'user1', name: 'previous' });
    db.prepare('UPDATE trace_runs SET total_tokens = ?, total_cost_usd = ?, status = ? WHERE id = ?').run(3, 0.000004, 'success', previous.id);
    const quotas = new UserQuotaRepo(db);
    quotas.create({ organizationId: 'org1', userId: 'user1', label: 'Daily limit', dailyTokens: 4, dailyCostMicros: 5 });
    const agentHash = 'c'.repeat(64);
    const specification = AgentSpecificationSchema.parse({
      role: 'Quota assistant', objective: 'Respect usage limits.', prompt: { system: 'Be concise.' },
      modelPolicy: { provider: 'anthropic', model: 'claude-haiku-5-5' }, lifecycle: { owner: 'test-team' },
    });
    let executeCalls = 0;
    const service = new DurableExecutionService(
      new ExecutionJobRepo(db),
      { get: async () => ({ hash: agentHash, workspaceId: 'ws1', schemaVersion: '1.0', parentHash: null, author: 'test', changeReason: 'test', status: 'published' as const, createdAt: '2026-01-01', publishedAt: '2026-01-01', specification }) },
      { execute: async () => { executeCalls += 1; return { totalTokens: 2, totalCost: 0.000002, totalLatencyMs: 1 }; } },
      new ExecutionCheckpointRepo(db), undefined, undefined, undefined, traces, quotas,
    );
    const worker = service.createWorker({ workerId: 'quota-test', pollMs: 2, leaseMs: 500, maxBackoffMs: 1, random: () => 0 });
    const job = service.enqueue({ organizationId: 'org1', actorId: 'user1', workspaceId: 'ws1', agentHash, inputs: {}, idempotencyKey: 'quota-test', maxAttempts: 1 });
    worker.start();
    await waitFor(() => new ExecutionJobRepo(db).get('org1', job.id).state === 'failed');
    await worker.stop();

    expect(new ExecutionJobRepo(db).get('org1', job.id).error).toContain('daily tokens quota exceeded');
    expect(executeCalls).toBe(0);
    expect((db.prepare('SELECT COUNT(*) AS count FROM user_quota_reservations WHERE execution_job_id = ?').get(job.id) as { count: number }).count).toBe(0);
  });

  describe('evidence record completeness', () => {
    const agentHash = 'f'.repeat(64);
    const specification = AgentSpecificationSchema.parse({
      role: 'Recorded tool user',
      objective: 'Use one tool and leave a complete record.',
      prompt: { system: 'Use tools.' },
      modelPolicy: { provider: 'anthropic', model: 'claude-haiku-5-5' },
      permissions: { allowedTools: ['kb_search'] },
      lifecycle: { owner: 'test-team' },
    });

    /**
     * Runs one job whose runner, standing in for the executor, reports a node
     * that called a model and kb_search, recording what `record` says.
     */
    const runRecorded = async (record: { model: boolean; tool: boolean; permission?: boolean }) => {
      const evidence = new EvidenceRepo(db);
      const sink = new AsyncEvidenceSink(evidence);
      const service = new DurableExecutionService(
        new ExecutionJobRepo(db),
        { get: async () => ({ hash: agentHash, workspaceId: 'ws1', schemaVersion: '1.0', parentHash: null, author: 'test', changeReason: 'test', status: 'published' as const, createdAt: '2026-01-01', publishedAt: '2026-01-01', specification }) },
        {
          execute: async (_hash, _manifest, options) => {
            const scope = { organizationId: 'org1', workspaceId: 'ws1', correlationId: options.executionId, traceId: options.traceRunId ?? null, stepId: 'answer' };
            if (record.permission ?? true) sink.record({ ...scope, eventType: 'permission.decided', payload: { toolName: 'kb_search', allowed: true, policies: ['agent-calls-declared-tool'] } });
            if (record.model) {
              sink.record({ ...scope, eventType: 'context.assembled', payload: { segments: [] } });
              sink.record({ ...scope, eventType: 'model.called', payload: { model: 'claude-haiku-5-5' } });
            }
            if (record.tool) sink.record({ ...scope, eventType: 'tool.called', payload: { name: 'kb_search', success: true } });
            return {
              status: 'completed',
              totalTokens: 40,
              totalCost: 0.001,
              totalLatencyMs: 1,
              nodeResults: { answer: { nodeId: 'answer', status: 'completed', output: 'done', totalTokens: 40, toolCalls: [{ tool: 'kb_search', args: {}, result: {} }] } },
            };
          },
        },
        new ExecutionCheckpointRepo(db),
        new ToolRegistry(),
        undefined,
        sink,
        new TraceRepo(db),
        undefined,
        undefined,
        0,
        Math.random,
        undefined,
        evidence,
      );
      const worker = service.createWorker({ workerId: 'record-test', pollMs: 2, leaseMs: 500, maxBackoffMs: 1, random: () => 0 });
      const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash, inputs: { input: 'hi' }, idempotencyKey: `record-${record.model}-${record.tool}-${record.permission ?? true}` });
      worker.start();
      await waitFor(() => ['completed', 'failed'].includes(new ExecutionJobRepo(db).get('org1', job.id).state));
      await worker.stop();
      return { job: new ExecutionJobRepo(db).get('org1', job.id), observed: evidence.listByOrganization('org1', { eventType: 'error.observed' }) };
    };

    it('completes a run whose every call is recorded', async () => {
      const { job, observed } = await runRecorded({ model: true, tool: true });
      expect({ state: job.state, error: job.error, observed: observed.map((event) => event.payload) }).toEqual({ state: 'completed', error: null, observed: [] });
    });

    it('quarantines a completed run whose tool call left no record: the job fails and the gap is recorded', async () => {
      const { job, observed } = await runRecorded({ model: true, tool: false });
      expect(job.state).toBe('failed');
      expect(job.error).toContain('run record incomplete: node answer called kb_search 1 times but 0 were recorded');
      expect(observed.map((event) => event.payload)).toContainEqual({ kind: 'record.incomplete', gaps: ['node answer called kb_search 1 times but 0 were recorded'] });
    });

    it('quarantines a run whose tool ran with no allowing permission decision', async () => {
      const { job } = await runRecorded({ model: true, tool: true, permission: false });
      expect(job.state).toBe('failed');
      expect(job.error).toContain('tool kb_search ran with no allowing permission.decided event');
    });

    it('quarantines a run whose model call left no record', async () => {
      const { job } = await runRecorded({ model: false, tool: true });
      expect(job.state).toBe('failed');
      expect(job.error).toContain('node answer used 40 tokens with no model.called event');
    });
  });
  it('releases a caller waiting on a run when the worker stops, and hands the run back to the queue', async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const service = new DurableExecutionService(
      new ExecutionJobRepo(db), { get: async () => { throw new Error('unused'); } }, { execute: async () => ({}) }, new ExecutionCheckpointRepo(db),
    );
    const worker = service.createWorker({
      workerId: 'stopping-test', pollMs: 2, leaseMs: 500, maxBackoffMs: 1, random: () => 0,
      // The run outlives the shutdown signal, as a model call in flight would.
      manifestRuns: { run: async () => { started(); await new Promise((resolve) => setTimeout(resolve, 50)); return {}; } },
    });
    const job = service.submitManifestRun({
      organizationId: 'org1', executionId: 'run-1', inputs: {},
      manifestRun: { manifestHash: 'm'.repeat(64), environment: 'dev', releaseId: null, preview: true, traceId: null },
    });
    worker.start();
    const waiting = service.waitForEnd('org1', job.id, undefined, 5).then(() => 'ended', (error: unknown) => error);
    await running;
    await worker.stop();
    // Before, the caller kept waiting for a job that would only run again after a restart, which held the shutdown open.
    expect(await waiting).toBeInstanceOf(ServerStoppingError);
    expect(new ExecutionJobRepo(db).get('org1', job.id).state).toBe('queued');
  });
  describe('architect jobs', () => {
    const architectRun = { intentId: 'intent-1', projectId: null, capabilityName: null };
    const newService = () => new DurableExecutionService(
      new ExecutionJobRepo(db), { get: async () => { throw new Error('unused'); } }, { execute: async () => ({}) }, new ExecutionCheckpointRepo(db),
    );

    it('runs an architect beside the manifest runs it waits on, even when every run slot would be taken', async () => {
      const service = newService();
      let manifestRunsStarted = 0;
      // One run slot: were the architect counted in it, the run it waits on could never be claimed.
      const worker = service.createWorker({
        workerId: 'coordinator-test', pollMs: 2, leaseMs: 2_000, maxBackoffMs: 1, random: () => 0, maxConcurrency: 1,
        manifestRuns: { run: async () => { manifestRunsStarted += 1; return { status: 'completed' }; } },
      });
      service.serveArchitectRuns({
        run: async (job) => {
          const child = service.submitManifestRun({
            organizationId: job.organizationId, executionId: `child-of-${job.id}`, inputs: {},
            manifestRun: { manifestHash: 'm'.repeat(64), environment: 'dev', releaseId: null, preview: true, traceId: null },
          });
          return { child: (await service.waitForEnd(job.organizationId, child.id, undefined, 2)).state };
        },
      });
      const job = service.submitArchitect({ organizationId: 'org1', actorId: 'user-1', architect: architectRun });
      worker.start();
      await waitFor(() => new ExecutionJobRepo(db).get('org1', job.id).state === 'completed');
      await worker.stop();
      expect(JSON.parse(new ExecutionJobRepo(db).get('org1', job.id).resultJson ?? 'null')).toEqual({ child: 'completed' });
      expect(manifestRunsStarted).toBe(1);
    });

    it('leaves architect jobs queued until the architect serves them, rather than failing them', async () => {
      const service = newService();
      const worker = service.createWorker({ workerId: 'unserved-test', pollMs: 2, leaseMs: 2_000, maxBackoffMs: 1, random: () => 0 });
      const job = service.submitArchitect({ organizationId: 'org1', actorId: 'user-1', architect: architectRun });
      worker.start();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(new ExecutionJobRepo(db).get('org1', job.id)).toMatchObject({ state: 'queued', attempts: 0 });
      service.serveArchitectRuns({ run: async () => ({ done: true }) });
      await waitFor(() => new ExecutionJobRepo(db).get('org1', job.id).state === 'completed');
      await worker.stop();
    });

    it('holds one unfinished run per intent, finds the newest run of an intent in any state, and cancels without a workspace', async () => {
      const service = newService();
      const first = service.submitArchitect({ organizationId: 'org1', actorId: 'user-1', architect: architectRun });
      expect(first).toMatchObject({ kind: 'architect', architect: architectRun, actorId: 'user-1', maxAttempts: 1, workspaceId: null });
      expect(() => service.submitArchitect({ organizationId: 'org1', actorId: 'user-1', architect: architectRun })).toThrow(/already queued or running/);
      expect(service.cancelJob('org1', first.id).state).toBe('cancelled');
      const second = service.submitArchitect({ organizationId: 'org1', actorId: 'user-2', architect: { ...architectRun, projectId: 'p' } });
      expect(service.findLatestByExclusiveKey('org1', 'architect:intent-1')?.id).toBe(second.id);
      expect(service.findLatestByExclusiveKey('org1', 'architect:intent-2')).toBeNull();
      // Another organization's job is not found, and cannot be cancelled.
      db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org2', 'Two', 'two', '2026-01-01', '2026-01-01')").run();
      expect(service.findLatestByExclusiveKey('org2', 'architect:intent-1')).toBeNull();
      expect(() => service.cancelJob('org2', second.id)).toThrow(/not found/);
      expect(new ExecutionJobRepo(db).get('org1', second.id).state).toBe('queued');
    });
  });

  describe('intent-outcome jobs', () => {
    const outcomeRun = { intentId: 'intent-1', intentSeq: 1, buildId: 'build-1', manifestHash: 'm'.repeat(64) };
    const newService = () => new DurableExecutionService(
      new ExecutionJobRepo(db), { get: async () => { throw new Error('unused'); } }, { execute: async () => ({}) }, new ExecutionCheckpointRepo(db),
    );

    it('runs an outcome beside the manifest runs its attempts wait on, even when every run slot would be taken', async () => {
      const service = newService();
      let manifestRunsStarted = 0;
      // One run slot: were the outcome counted in it, the attempt it waits on could never be claimed.
      const worker = service.createWorker({
        workerId: 'outcome-coordinator-test', pollMs: 2, leaseMs: 2_000, maxBackoffMs: 1, random: () => 0, maxConcurrency: 1,
        manifestRuns: { run: async () => { manifestRunsStarted += 1; return { status: 'completed' }; } },
      });
      service.serveIntentOutcomes({
        run: async (job) => {
          const attempt = service.submitManifestRun({
            organizationId: job.organizationId, executionId: `attempt-of-${job.id}`, inputs: {},
            manifestRun: { manifestHash: job.intentOutcome.manifestHash, environment: 'dev', releaseId: null, preview: true, traceId: null },
          });
          return { attempt: (await service.waitForEnd(job.organizationId, attempt.id, undefined, 2)).state };
        },
      });
      const job = service.submitIntentOutcome({ organizationId: 'org1', actorId: 'user-1', intentOutcome: outcomeRun, inputs: {} });
      worker.start();
      await waitFor(() => new ExecutionJobRepo(db).get('org1', job.id).state === 'completed');
      await worker.stop();
      expect(JSON.parse(new ExecutionJobRepo(db).get('org1', job.id).resultJson ?? 'null')).toEqual({ attempt: 'completed' });
      expect(manifestRunsStarted).toBe(1);
    });

    it('leaves outcome jobs queued until the Steward serves them, rather than failing them', async () => {
      const service = newService();
      const worker = service.createWorker({ workerId: 'outcome-unserved-test', pollMs: 2, leaseMs: 2_000, maxBackoffMs: 1, random: () => 0 });
      const job = service.submitIntentOutcome({ organizationId: 'org1', actorId: 'user-1', intentOutcome: outcomeRun, inputs: {} });
      worker.start();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(new ExecutionJobRepo(db).get('org1', job.id)).toMatchObject({ state: 'queued', attempts: 0 });
      service.serveIntentOutcomes({ run: async () => ({ done: true }) });
      await waitFor(() => new ExecutionJobRepo(db).get('org1', job.id).state === 'completed');
      await worker.stop();
    });

    it('holds one unfinished outcome per intent with its inputs, apart from the intent\'s architect runs and from other organizations', () => {
      const service = newService();
      const first = service.submitIntentOutcome({ organizationId: 'org1', actorId: 'user-1', intentOutcome: outcomeRun, inputs: { review: 'Love it' } });
      expect(first).toMatchObject({ kind: 'intent-outcome', intentOutcome: outcomeRun, actorId: 'user-1', maxAttempts: 1, workspaceId: null, architect: null });
      expect(JSON.parse(first.inputJson)).toEqual({ review: 'Love it' });
      expect(() => service.submitIntentOutcome({ organizationId: 'org1', actorId: 'user-2', intentOutcome: outcomeRun, inputs: {} })).toThrow(/already queued or running/);
      // An architect run of the same intent holds another key.
      service.submitArchitect({ organizationId: 'org1', actorId: 'user-1', architect: { intentId: 'intent-1', projectId: null, capabilityName: null } });
      expect(service.cancelJob('org1', first.id).state).toBe('cancelled');
      const second = service.submitIntentOutcome({ organizationId: 'org1', actorId: 'user-2', intentOutcome: { ...outcomeRun, buildId: 'build-2' }, inputs: {} });
      expect(service.findLatestByExclusiveKey('org1', 'intent-outcome:intent-1')?.id).toBe(second.id);
      expect(service.findLatestByExclusiveKey('org1', 'intent-outcome:intent-2')).toBeNull();
      db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org2', 'Two', 'two', '2026-01-01', '2026-01-01')").run();
      expect(service.findLatestByExclusiveKey('org2', 'intent-outcome:intent-1')).toBeNull();
      expect(() => service.cancelJob('org2', second.id)).toThrow(/not found/);
      // Another organization holds its own key for an intent of the same id.
      expect(service.submitIntentOutcome({ organizationId: 'org2', actorId: 'user-3', intentOutcome: outcomeRun, inputs: {} }).organizationId).toBe('org2');
    });
  });
});
