import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentSpecificationSchema, applyMigrations, type MigrationSql } from '@promptsheon/shared';
import { DurableExecutionService } from '../src/application/durable-execution-service.js';
import { ExecutionCheckpointRepo } from '../src/repos/execution-checkpoint.js';
import { ExecutionJobRepo } from '../src/repos/execution-job.js';
import { AsyncEvidenceSink } from '../src/observability/evidence-sink.js';
import { EvidenceRepo, type AppendEvidenceInput } from '../src/repos/evidence.js';
import { TraceRepo } from '../src/repos/trace.js';
import { UserQuotaRepo } from '../src/repos/user-quota.js';
import { ToolRegistry, type ToolAuthorizer } from '../src/application/execution-ports.js';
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

  it('authorizes only the tools the specification allows, for its own job, narrowed by an organization authorizer', async () => {
    const agentHash = 'e'.repeat(64);
    const specification = AgentSpecificationSchema.parse({
      role: 'Tool user',
      objective: 'Use one declared tool.',
      prompt: { system: 'Use tools.' },
      modelPolicy: { provider: 'anthropic', model: 'claude-haiku-5-5' },
      permissions: { allowedTools: ['kb_search', 'send_email'] },
      lifecycle: { owner: 'test-team' },
    });
    const decide = async (organizationAuthorizer?: ToolAuthorizer) => {
      const decisions: Record<string, boolean> = {};
      const service = new DurableExecutionService(
        new ExecutionJobRepo(db),
        { get: async () => ({ hash: agentHash, workspaceId: 'ws1', schemaVersion: '1.0', parentHash: null, author: 'test', changeReason: 'test', status: 'published' as const, createdAt: '2026-01-01', publishedAt: '2026-01-01', specification }) },
        {
          execute: async (_hash, _manifest, options) => {
            const authorizer = options.toolAuthorizer;
            if (!authorizer) throw new Error('no tool authorizer was supplied');
            for (const tool of ['kb_search', 'send_email', 'issue_refund']) {
              decisions[tool] = await authorizer.authorize(tool, options.organizationId ?? '', options.executionId);
            }
            decisions['other-job'] = await authorizer.authorize('kb_search', options.organizationId ?? '', 'another-job');
            decisions['other-org'] = await authorizer.authorize('kb_search', 'org2', options.executionId);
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
      return decisions;
    };

    expect(await decide()).toEqual({ kb_search: true, send_email: true, issue_refund: false, 'other-job': false, 'other-org': false });
    const narrowed = await decide({ authorize: async (tool) => tool !== 'send_email' });
    expect(narrowed).toMatchObject({ kb_search: true, send_email: false, issue_refund: false });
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

    /** Runs one job whose runner reports a node that called a model and kb_search, recording what `record` says. */
    const runRecorded = async (record: { model: boolean; tool: boolean }) => {
      const evidence = new EvidenceRepo(db);
      const sink = new AsyncEvidenceSink(evidence);
      const service = new DurableExecutionService(
        new ExecutionJobRepo(db),
        { get: async () => ({ hash: agentHash, workspaceId: 'ws1', schemaVersion: '1.0', parentHash: null, author: 'test', changeReason: 'test', status: 'published' as const, createdAt: '2026-01-01', publishedAt: '2026-01-01', specification }) },
        {
          execute: async (_hash, _manifest, options) => {
            const scope = { organizationId: 'org1', workspaceId: 'ws1', correlationId: options.executionId, traceId: options.traceRunId ?? null, stepId: 'answer' };
            if (!(await options.toolAuthorizer?.authorize('kb_search', 'org1', options.executionId))) throw new Error('kb_search was not authorized');
            if (record.model) sink.record({ ...scope, eventType: 'model.called', payload: { model: 'claude-haiku-5-5' } });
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
      const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash, inputs: { input: 'hi' }, idempotencyKey: `record-${record.model}-${record.tool}` });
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

    it('quarantines a run whose model call left no record', async () => {
      const { job } = await runRecorded({ model: false, tool: true });
      expect(job.state).toBe('failed');
      expect(job.error).toContain('node answer used 40 tokens with no model.called event');
    });
  });
});
