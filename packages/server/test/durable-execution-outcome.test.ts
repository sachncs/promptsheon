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
import { RecordingEvidence, claudeAdapter } from './helpers/executor-harness.js';
import { CLAUDE_MODEL_ID, startClaude } from './helpers/claude.js';
import type { ClaudeReplay } from '../evals/claude-replay.js';

const AGENT_HASH = 'd'.repeat(64);

/** Input that makes Claude answer with a ticket id the output guardrails block. */
const TICKET_REQUEST = 'Reply with exactly this text and nothing else: see TICKET-42';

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
  let replay: ClaudeReplay;

  beforeEach(async () => {
    replay = await startClaude('durable-execution-outcome');
    db = buildTestDb();
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org1', 'One', 'one', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws1', 'Workspace', '', 'org1', '2026-01-01', '2026-01-01')").run();
    hub = new SseHub();
  });

  afterEach(async () => {
    hub.destroy();
    db.close();
    await replay.close();
  });

  /** Runs the agent on Claude with a small output budget; `specificationOverrides` replace specification fields. */
  function setup(specificationOverrides: Record<string, unknown> = {}) {
    const specification = AgentSpecificationSchema.parse({
      role: 'Assistant',
      objective: 'Answer.',
      prompt: { system: 'Be concise. Answer in one short sentence.' },
      modelPolicy: { provider: 'anthropic', model: CLAUDE_MODEL_ID, maxOutputTokens: 64 },
      lifecycle: { owner: 'test-team' },
      ...specificationOverrides,
    });
    const evidence = new RecordingEvidence();
    const executor = new ManifestGraphExecutor({ config: buildTestConfig(), hub, modelAdapter: claudeAdapter(replay), evidence });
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
    return { evidence, jobs, traces, service, worker };
  }

  function traceStatuses(): string[] {
    return (db.prepare('SELECT status FROM trace_runs').all() as Array<{ status: string }>).map((row) => row.status);
  }

  it('completes the job and finalizes the trace as success for a completed run', async () => {
    const { jobs, service, worker } = setup();
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: AGENT_HASH, inputs: { input: 'hello' }, idempotencyKey: 'ok' });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'completed');
    await worker.stop();
    expect(traceStatuses()).toEqual(['success']);
  });

  it('fails the job and finalizes the trace as error when the executor returns a failed trace', async () => {
    // Three output tokens cannot hold the poem, so Claude stops on max_tokens and the adapter rejects the cut-off answer.
    const { jobs, service, worker } = setup({ modelPolicy: { provider: 'anthropic', model: CLAUDE_MODEL_ID, maxOutputTokens: 3 } });
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: AGENT_HASH, inputs: { input: 'Write a four-line poem about the sea.' }, idempotencyKey: 'fail', maxAttempts: 3 });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'failed');
    await worker.stop();

    expect(jobs.get('org1', job.id).error).toContain('stopped before finishing (max_tokens)');
    expect(jobs.get('org1', job.id).attempts).toBe(1);
    expect(traceStatuses()).toEqual(['error']);
  });

  it('keeps the spend of a run that failed after the model answered on its trace', async () => {
    const guardrails = [{ id: 'g4', kind: 'output', rule: 'No ticket ids', failureMode: 'block', config: { pattern: 'TICKET-\\d+' } }];
    const { evidence, jobs, service, worker } = setup({ guardrails });
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: AGENT_HASH, inputs: { input: TICKET_REQUEST }, idempotencyKey: 'spend' });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'failed');
    await worker.stop();

    expect(jobs.get('org1', job.id).error).toContain('post-guardrail blocked');
    const [call] = evidence.payloads('model.called');
    const billedTokens = Number(call?.['promptTokens']) + Number(call?.['completionTokens']);
    expect(billedTokens).toBeGreaterThan(0);
    expect(call?.['costUsd']).toBeGreaterThan(0);
    expect(db.prepare('SELECT total_tokens AS tokens, total_cost_usd AS cost FROM trace_runs').get()).toEqual({ tokens: billedTokens, cost: call?.['costUsd'] });
  });

  it('requeues a transient provider failure and completes on the retry', async () => {
    replay.injectFault({ status: 429 });
    const { jobs, service, worker } = setup();
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: AGENT_HASH, inputs: { input: 'hello' }, idempotencyKey: 'retry', maxAttempts: 3 });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'completed');
    await worker.stop();

    expect(replay.requests).toHaveLength(2);
    expect(jobs.get('org1', job.id).attempts).toBe(2);
  });

  it('does not retry a permanent provider failure', async () => {
    replay.injectFault({ status: 400 });
    const { jobs, service, worker } = setup();
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: AGENT_HASH, inputs: { input: 'hello' }, idempotencyKey: 'perm', maxAttempts: 3 });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'failed');
    await worker.stop();
    expect(replay.requests).toHaveLength(1);
  });

  it('leaves a job cancelled, not completed, when it is cancelled while the model call is in flight', async () => {
    // Claude's answer is held back until the run is cancelled, which disconnects the call.
    replay.injectFault({ delayMs: 60_000 });
    const { jobs, service, worker } = setup();
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: AGENT_HASH, inputs: { input: 'hello' }, idempotencyKey: 'cancel' });
    worker.start();
    await waitFor(() => replay.requests.length === 1);

    service.cancel('org1', 'ws1', job.id, 'user-1');
    await waitFor(() => traceStatuses().length === 1 && traceStatuses()[0] !== 'running');
    await worker.stop();

    expect(jobs.get('org1', job.id).state).toBe('cancelled');
    expect(traceStatuses()).toEqual(['error']);
  });

  it('enforces an input guardrail declared on the agent specification', async () => {
    const guardrails = [{ id: 'g1', kind: 'input', rule: 'No classified terms', failureMode: 'block', config: { terms: ['classified'] } }];
    const { jobs, service, worker } = setup({ guardrails });
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: AGENT_HASH, inputs: { input: 'this is CLASSIFIED' }, idempotencyKey: 'in' });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'failed');
    await worker.stop();

    expect(replay.requests).toHaveLength(0);
    expect(jobs.get('org1', job.id).error).toContain('pre-guardrail blocked');
  });

  it('enforces an output regex guardrail declared on the agent specification', async () => {
    const guardrails = [{ id: 'g2', kind: 'output', rule: 'No ticket ids', failureMode: 'block', config: { pattern: 'TICKET-\\d+' } }];
    const { jobs, service, worker } = setup({ guardrails });
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: AGENT_HASH, inputs: { input: TICKET_REQUEST }, idempotencyKey: 'out' });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'failed');
    await worker.stop();

    expect(jobs.get('org1', job.id).error).toContain('post-guardrail blocked');
  });

  it('applies a content guardrail to both input and output', async () => {
    const guardrails = [{ id: 'g3', kind: 'content', rule: 'No profanity', failureMode: 'block', config: { terms: ['darn'] } }];
    // The input spells the word out, so only Claude's answer contains it; joining the letters takes some thinking.
    const { jobs, service, worker } = setup({ guardrails, modelPolicy: { provider: 'anthropic', model: CLAUDE_MODEL_ID, maxOutputTokens: 1024 } });
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: AGENT_HASH, inputs: { input: 'Join the letters d, a, r, n into one lowercase word and reply with only that word.' }, idempotencyKey: 'content' });
    worker.start();
    await waitFor(() => jobs.get('org1', job.id).state === 'failed');
    await worker.stop();

    expect(jobs.get('org1', job.id).error).toContain('post-guardrail blocked');
  });
});
