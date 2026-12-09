import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentSpecificationSchema } from '@promptsheon/shared';
import { ManifestGraphExecutor } from '../src/agents/executor/executor.js';
import { DurableExecutionService } from '../src/application/durable-execution-service.js';
import { ExecutionCheckpointRepo } from '../src/repos/execution-checkpoint.js';
import { ExecutionJobRepo } from '../src/repos/execution-job.js';
import { TraceRepo } from '../src/repos/trace.js';
import { SseHub } from '../src/sse/hub.js';
import { buildTestDb } from './helpers/db.js';
import { buildTestConfig } from './helpers/config.js';
import { ScriptedAdapter, type ScriptedAdapterStep } from './helpers/scripted-adapter.js';
import { GatedAdapter } from './helpers/executor-harness.js';
import type { ModelAdapter } from '../src/application/execution-ports.js';

const AGENT_HASH = 'd'.repeat(64);

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition was not reached');
}

describe('DurableExecutionService with the real executor', () => {
  let db: Database.Database;
  let hub: SseHub;

  beforeEach(() => {
    db = buildTestDb();
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org1', 'One', 'one', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws1', 'Workspace', '', 'org1', '2026-01-01', '2026-01-01')").run();
    hub = new SseHub();
  });

  afterEach(() => {
    hub.destroy();
    db.close();
  });

  function scripted(steps: ScriptedAdapterStep[]): ScriptedAdapter {
    return new ScriptedAdapter(steps, 'simulator');
  }

  function setup<A extends ModelAdapter>(adapter: A, specificationOverrides: Record<string, unknown> = {}) {
    const specification = AgentSpecificationSchema.parse({
      role: 'Assistant',
      objective: 'Answer.',
      prompt: { system: 'Be concise.' },
      modelPolicy: { provider: 'simulator', model: 'promptsheon-simulator' },
      lifecycle: { owner: 'test-team' },
      ...specificationOverrides,
    });
    const executor = new ManifestGraphExecutor({ config: buildTestConfig(), hub, modelAdapter: adapter });
    const jobs = new ExecutionJobRepo(db);
    const traces = new TraceRepo(db);
    const service = new DurableExecutionService(
      jobs,
      { get: async () => ({ hash: AGENT_HASH, workspaceId: 'ws1', schemaVersion: '1.0', parentHash: null, author: 'test', changeReason: 'test', status: 'published' as const, createdAt: '2026-01-01', publishedAt: '2026-01-01', specification }) },
      executor,
      new ExecutionCheckpointRepo(db),
      undefined, undefined, undefined, traces,
    );
    const worker = service.createWorker({ workerId: 'outcome-test', pollMs: 2, leaseMs: 500, maxBackoffMs: 1, random: () => 0 });
    return { adapter, jobs, traces, service, worker };
  }

  function traceStatuses(): string[] {
    return (db.prepare('SELECT status FROM trace_runs').all() as Array<{ status: string }>).map((row) => row.status);
  }

  it('completes the job and finalizes the trace as success for a completed run', async () => {
    const { jobs, service, worker } = setup(scripted([{ text: 'fine' }]));
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: AGENT_HASH, inputs: { input: 'hello' }, idempotencyKey: 'ok' });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'completed');
    await worker.stop();
    expect(traceStatuses()).toEqual(['success']);
  });

  it('fails the job and finalizes the trace as error when the executor returns a failed trace', async () => {
    const { jobs, service, worker } = setup(scripted([new Error('model refused')]));
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: AGENT_HASH, inputs: { input: 'hello' }, idempotencyKey: 'fail' });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'failed');
    await worker.stop();

    expect(jobs.get('org1', job.id).error).toContain('model refused');
    expect(traceStatuses()).toEqual(['error']);
  });

  it('keeps the spend of a run that failed after the model answered on its trace', async () => {
    const guardrails = [{ id: 'g4', kind: 'output', rule: 'No ticket ids', failureMode: 'block', config: { pattern: 'TICKET-\\d+' } }];
    const { jobs, service, worker } = setup(scripted([{ text: 'see TICKET-42', promptTokens: 30, completionTokens: 12, costUsd: 0.25 }]), { guardrails });
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: AGENT_HASH, inputs: { input: 'hi' }, idempotencyKey: 'spend' });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'failed');
    await worker.stop();

    expect(db.prepare('SELECT total_tokens AS tokens, total_cost_usd AS cost FROM trace_runs').get()).toEqual({ tokens: 42, cost: 0.25 });
  });

  it('requeues a transient provider failure and completes on the retry', async () => {
    const throttled = Object.assign(new Error('rate limited'), { status: 429 });
    const { adapter, jobs, service, worker } = setup(scripted([throttled, { text: 'recovered' }]));
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: AGENT_HASH, inputs: { input: 'hello' }, idempotencyKey: 'retry', maxAttempts: 3 });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'completed');
    await worker.stop();

    expect(adapter.requests).toHaveLength(2);
    expect(jobs.get('org1', job.id).attempts).toBe(2);
  });

  it('does not retry a permanent provider failure', async () => {
    const bad = Object.assign(new Error('bad request'), { status: 400 });
    const { adapter, jobs, service, worker } = setup(scripted([bad, { text: 'unused' }]));
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: AGENT_HASH, inputs: { input: 'hello' }, idempotencyKey: 'perm', maxAttempts: 3 });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'failed');
    await worker.stop();
    expect(adapter.requests).toHaveLength(1);
  });

  it('leaves a job cancelled, not completed, when it is cancelled while the model call is in flight', async () => {
    const gated = new GatedAdapter('simulator');
    const { jobs, service, worker } = setup(gated);
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: AGENT_HASH, inputs: { input: 'hello' }, idempotencyKey: 'cancel' });
    worker.start();
    await waitFor(() => gated.started.length === 1);

    service.cancel('org1', 'ws1', job.id);
    await waitFor(() => traceStatuses().length === 1 && traceStatuses()[0] !== 'running');
    await worker.stop();

    expect(jobs.get('org1', job.id).state).toBe('cancelled');
    expect(traceStatuses()).toEqual(['error']);
  });

  it('enforces an input guardrail declared on the agent specification', async () => {
    const guardrails = [{ id: 'g1', kind: 'input', rule: 'No classified terms', failureMode: 'block', config: { terms: ['classified'] } }];
    const { adapter, jobs, service, worker } = setup(scripted([{ text: 'unused' }]), { guardrails });
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: AGENT_HASH, inputs: { input: 'this is CLASSIFIED' }, idempotencyKey: 'in' });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'failed');
    await worker.stop();

    expect(adapter.requests).toHaveLength(0);
    expect(jobs.get('org1', job.id).error).toContain('pre-guardrail blocked');
  });

  it('enforces an output regex guardrail declared on the agent specification', async () => {
    const guardrails = [{ id: 'g2', kind: 'output', rule: 'No ticket ids', failureMode: 'block', config: { pattern: 'TICKET-\\d+' } }];
    const { jobs, service, worker } = setup(scripted([{ text: 'see TICKET-42' }]), { guardrails });
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: AGENT_HASH, inputs: { input: 'hi' }, idempotencyKey: 'out' });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'failed');
    await worker.stop();

    expect(jobs.get('org1', job.id).error).toContain('post-guardrail blocked');
  });

  it('applies a content guardrail to both input and output', async () => {
    const guardrails = [{ id: 'g3', kind: 'content', rule: 'No profanity', failureMode: 'block', config: { terms: ['darn'] } }];
    const { jobs, service, worker } = setup(scripted([{ text: 'well darn' }]), { guardrails });
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: AGENT_HASH, inputs: { input: 'clean' }, idempotencyKey: 'content' });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'failed');
    await worker.stop();

    expect(jobs.get('org1', job.id).error).toContain('post-guardrail blocked');
  });
});
