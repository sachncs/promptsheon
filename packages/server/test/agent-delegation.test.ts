import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentSpecificationSchema, applyMigrations, type AgentSpecification, type MigrationSql } from '@promptsheon/shared';
import {
  DELEGATE_TOOL,
  DelegationBudget,
  DelegationRefusedError,
  MAX_DELEGATION_DEPTH,
  delegateTool,
  narrowPermissions,
  type DelegatingRun,
  type DelegationDeps,
} from '../src/application/agent-delegation.js';
import { DurableExecutionService } from '../src/application/durable-execution-service.js';
import { NO_REACH, ToolRegistry, type AgentPermissions, type ToolInvocationContext } from '../src/application/execution-ports.js';
import type { AgentSpecificationRecord } from '../src/repos/agent-specification.js';
import { ExecutionCheckpointRepo } from '../src/repos/execution-checkpoint.js';
import { ExecutionJobRepo } from '../src/repos/execution-job.js';
import { productionToolPolicy } from './helpers/executor-harness.js';

const PARENT = 'a'.repeat(64);
const CHILD = 'b'.repeat(64);

const specOf = (overrides: Record<string, unknown> = {}): AgentSpecification => AgentSpecificationSchema.parse({
  role: 'Helper',
  objective: 'Help.',
  prompt: { system: 'Help.', template: '{{task}}' },
  modelPolicy: { provider: 'anthropic', model: 'claude-haiku-5-5' },
  lifecycle: { owner: 'test-team' },
  ...overrides,
});

const recordOf = (hash: string, specification: AgentSpecification, status: AgentSpecificationRecord['status'] = 'published'): AgentSpecificationRecord => ({
  hash, workspaceId: 'ws1', schemaVersion: '1.0', parentHash: null, author: 'test', changeReason: 'test', status,
  createdAt: '2026-01-01', publishedAt: status === 'published' ? '2026-01-01' : null, specification,
});

const wide: AgentPermissions = { tools: ['kb_search', 'send_email', DELEGATE_TOOL], network: 'unrestricted', filesystem: 'workspace', secrets: 'declared', delegation: true };

const context = (idempotencyKey = 'e1:n1:agent.delegate:x:0'): ToolInvocationContext => ({
  organizationId: 'org1', executionId: 'e1', signal: new AbortController().signal, idempotencyKey,
});

describe('narrowing the permissions an invoked agent runs with', () => {
  it('keeps only what both agents allow, so passing work on never widens it', () => {
    const child = specOf({
      permissions: { allowedTools: ['kb_search', 'issue_refund'], network: 'restricted', filesystem: 'none', secrets: 'declared' },
      capabilities: { tools: [], delegation: true },
    });
    expect(narrowPermissions(wide, child, 1)).toEqual({
      tools: ['kb_search', DELEGATE_TOOL], network: 'restricted', filesystem: 'none', secrets: 'declared', delegation: true,
    });
    // A narrow parent stays narrow, whatever the invoked agent's specification asks for.
    const narrow: AgentPermissions = { tools: ['kb_search'], ...NO_REACH, delegation: false, dataCeilings: { kb_search: 'public' } };
    const greedy = specOf({ permissions: { allowedTools: ['kb_search', 'send_email'], network: 'unrestricted', filesystem: 'workspace', secrets: 'declared' }, capabilities: { tools: [], delegation: true } });
    expect(narrowPermissions(narrow, greedy, 1)).toEqual({ tools: ['kb_search'], ...NO_REACH, delegation: false, dataCeilings: { kb_search: 'public' } });
  });

  it('stops delegation at the deepest level, and when the invoked agent may not delegate', () => {
    const delegating = specOf({ permissions: { allowedTools: ['kb_search'] }, capabilities: { tools: [], delegation: true } });
    expect(narrowPermissions(wide, delegating, MAX_DELEGATION_DEPTH - 1).delegation).toBe(true);
    expect(narrowPermissions(wide, delegating, MAX_DELEGATION_DEPTH)).toMatchObject({ tools: ['kb_search'], delegation: false });
    expect(narrowPermissions(wide, specOf({ permissions: { allowedTools: ['kb_search'] } }), 1)).toMatchObject({ tools: ['kb_search'], delegation: false });
  });
});

describe('the Cedar delegation decision', () => {
  const decide = (permissions: AgentPermissions, targetOrg = 'org1') => productionToolPolicy().decideInvoke({
    organizationId: 'org1', agentId: PARENT, permissions, target: { id: CHILD, organizationId: targetOrg },
  });

  it('permits an agent that may delegate to invoke an agent of its own organization', () => {
    expect(decide(wide)).toEqual({ allow: true, policies: ['agent-delegates'] });
  });

  it('refuses an agent that may not delegate, and any agent of another organization', () => {
    expect(decide({ ...wide, delegation: false }).allow).toBe(false);
    expect(decide(wide, 'org2').allow).toBe(false);
  });

  it('decides an agent invoking itself as one entity, which its own organization permits', () => {
    const self = productionToolPolicy().decideInvoke({
      organizationId: 'org1', agentId: PARENT, permissions: wide, target: { id: PARENT, organizationId: 'org1' },
    });
    expect(self).toEqual({ allow: true, policies: ['agent-delegates'] });
  });
});

describe('the delegate tool', () => {
  const childSpec = specOf({ permissions: { allowedTools: ['kb_search'] }, resourceBudget: { maxCostUsd: 0.5 } });
  const root = (budget = new DelegationBudget(1)): DelegatingRun => ({
    organizationId: 'org1', workspaceId: 'ws1', executionId: 'e1', agentHash: PARENT, permissions: wide, depth: 0, budget,
  });
  const deps = (record: AgentSpecificationRecord, ran: Array<{ run: DelegatingRun; inputs: Record<string, string>; maxCostUsd: number }> = []): DelegationDeps => ({
    load: async (workspaceId, hash) => {
      if (workspaceId !== 'ws1' || hash !== record.hash) throw new Error('not found');
      return record;
    },
    policy: productionToolPolicy(),
    run: async (_record, run, inputs, maxCostUsd) => {
      ran.push({ run, inputs, maxCostUsd });
      return { status: 'completed', totalCost: 0.2, totalTokens: 40, nodeResults: { [`${CHILD}:leaf`]: { output: 'done' } } };
    },
  });

  it('runs the invoked agent with narrowed permissions, returns its output, and spends from the shared budget', async () => {
    const ran: Array<{ run: DelegatingRun; inputs: Record<string, string>; maxCostUsd: number }> = [];
    const budget = new DelegationBudget(0.6);
    const tool = delegateTool(root(budget), deps(recordOf(CHILD, childSpec), ran));
    expect(tool).toMatchObject({ name: DELEGATE_TOOL, reach: NO_REACH, dataClass: 'internal' });

    const result = await tool.invoke({ agentHash: CHILD, inputs: { task: 'look it up' } }, context());
    expect(result).toEqual({ agentHash: CHILD, status: 'completed', outputs: { [`${CHILD}:leaf`]: 'done' } });
    expect(ran[0]?.run).toMatchObject({ agentHash: CHILD, depth: 1, workspaceId: 'ws1', permissions: { tools: ['kb_search'], delegation: false } });
    expect(ran[0]?.inputs).toEqual({ task: 'look it up' });
    // The child gets the lesser of its own budget and what the chain has left.
    expect(ran[0]?.maxCostUsd).toBe(0.5);
    expect(budget.spent).toEqual({ costUsd: 0.2, tokens: 40 });

    await tool.invoke({ agentHash: CHILD, inputs: {} }, context('e1:n1:agent.delegate:y:0'));
    expect(ran[1]?.maxCostUsd).toBeCloseTo(0.4);
    // The same call resumed gets the same child execution id; another call gets another.
    expect(ran[0]?.run.executionId).toMatch(/^e1:delegate:[a-f0-9]{16}$/);
    expect(ran[1]?.run.executionId).not.toBe(ran[0]?.run.executionId);
    await tool.invoke({ agentHash: CHILD, inputs: {} }, context());
    expect(ran[2]?.run.executionId).toBe(ran[0]?.run.executionId);
  });

  it('refuses a run past the deepest level, an unpublished agent, a refused policy and a spent budget, running nothing', async () => {
    const ran: Array<{ run: DelegatingRun; inputs: Record<string, string>; maxCostUsd: number }> = [];
    const call = (run: DelegatingRun, record = recordOf(CHILD, childSpec)) => delegateTool(run, deps(record, ran)).invoke({ agentHash: CHILD, inputs: {} }, context());
    const refused = async (promise: Promise<unknown>, reason: DelegationRefusedError['reason']) => {
      await expect(promise).rejects.toBeInstanceOf(DelegationRefusedError);
      await expect(promise).rejects.toMatchObject({ reason });
    };
    await refused(call({ ...root(), depth: MAX_DELEGATION_DEPTH }), 'depth');
    await refused(call(root(), recordOf(CHILD, childSpec, 'draft')), 'not-published');
    await refused(call({ ...root(), permissions: { ...wide, delegation: false } }), 'policy');
    const spent = new DelegationBudget(0.1);
    spent.record(0.1, 1);
    await refused(call(root(spent)), 'budget');
    // An agent outside the workspace is not found at all.
    await expect(delegateTool(root(), deps(recordOf('c'.repeat(64), childSpec), ran)).invoke({ agentHash: CHILD, inputs: {} }, context())).rejects.toThrow('not found');
    // Malformed input never reaches the store.
    await expect(delegateTool(root(), deps(recordOf(CHILD, childSpec), ran)).invoke({ agentHash: 'x', inputs: {} }, context())).rejects.toThrow(/agentHash/);
    expect(ran).toEqual([]);
  });
});

describe('delegation in a durable run', () => {
  const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'shared', 'db', 'migrations');
  const migrations: MigrationSql[] = readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.up.sql'))
    .map((file) => ({ version: Number.parseInt(file.split('_')[0] ?? '0', 10), name: file, up: readFileSync(join(migrationsDir, file), 'utf8') }))
    .sort((left, right) => left.version - right.version);
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, migrations);
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org1', 'One', 'one', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws1', 'Workspace', '', 'org1', '2026-01-01', '2026-01-01')").run();
  });
  afterEach(() => db.close());

  /** Runs a job of the parent agent; its stand-in executor calls the delegate tool once, as a model would. */
  const runParent = async (parent: AgentSpecification, childCost: number) => {
    const records = new Map([[PARENT, recordOf(PARENT, parent)], [CHILD, recordOf(CHILD, specOf({ permissions: { allowedTools: ['kb_search'] } }))]]);
    const runs: Array<{ hash: string; tools: string[] | undefined; registered: string[] }> = [];
    const service = new DurableExecutionService(
      new ExecutionJobRepo(db),
      { get: async (_workspaceId, hash) => records.get(hash) ?? Promise.reject(new Error('not found')) },
      {
        execute: async (hash, _manifest, options) => {
          runs.push({ hash, tools: options.permissions?.tools.slice(), registered: options.toolRegistry?.list().map((tool) => tool.name) ?? [] });
          if (hash === CHILD) return { status: 'completed', totalTokens: 10, totalCost: childCost, totalLatencyMs: 1, nodeResults: { leaf: { output: 'child says hi' } } };
          const delegate = options.toolRegistry?.get(DELEGATE_TOOL);
          const handed = delegate ? await delegate.invoke({ agentHash: CHILD, inputs: { task: 'hi' } }, { organizationId: 'org1', executionId: options.executionId, signal: new AbortController().signal }) : null;
          return { status: 'completed', totalTokens: 5, totalCost: 0.01, totalLatencyMs: 1, nodeResults: { leaf: { output: JSON.stringify(handed) } } };
        },
      },
      new ExecutionCheckpointRepo(db),
      new ToolRegistry(),
      undefined, undefined, undefined, undefined, undefined, 0, Math.random, undefined, undefined, undefined,
      productionToolPolicy(),
    );
    const worker = service.createWorker({ workerId: 'delegation-test', pollMs: 2, leaseMs: 500, maxBackoffMs: 1, random: () => 0 });
    const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: PARENT, inputs: { task: 'go' }, idempotencyKey: `delegation-${childCost}-${parent.capabilities.delegation}`, maxAttempts: 1 });
    worker.start();
    const jobs = new ExecutionJobRepo(db);
    for (let attempt = 0; attempt < 200 && !['completed', 'failed'].includes(jobs.get('org1', job.id).state); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await worker.stop();
    return { runs, job: jobs.get('org1', job.id) };
  };

  it('gives an agent that may delegate the delegate tool, runs the invoked agent narrowed, and counts its spend', async () => {
    const parent = specOf({ permissions: { allowedTools: ['kb_search', 'send_email'] }, capabilities: { tools: [], delegation: true }, resourceBudget: { maxCostUsd: 1 } });
    const { runs, job } = await runParent(parent, 0.2);
    expect(job.state).toBe('completed');
    expect(runs).toEqual([
      { hash: PARENT, tools: ['kb_search', 'send_email', DELEGATE_TOOL], registered: [DELEGATE_TOOL] },
      // The invoked agent may use only what both allow, and may not delegate further.
      { hash: CHILD, tools: ['kb_search'], registered: [] },
    ]);
  });

  it('fails the run when the delegated spend takes it over its budget', async () => {
    const parent = specOf({ permissions: { allowedTools: ['kb_search'] }, capabilities: { tools: [], delegation: true }, resourceBudget: { maxCostUsd: 0.1 } });
    const { job } = await runParent(parent, 0.095);
    expect(job.state).toBe('failed');
    expect(job.error).toMatch(/cost budget exhausted/);
  });

  it('gives an agent whose specification does not allow delegation no delegate tool', async () => {
    const { runs, job } = await runParent(specOf({ permissions: { allowedTools: ['kb_search'] } }), 0);
    expect(job.state).toBe('completed');
    expect(runs).toEqual([{ hash: PARENT, tools: ['kb_search'], registered: [] }]);
  });
});
