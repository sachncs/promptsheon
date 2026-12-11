import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentSpecificationSchema, type AgentSpecification } from '@promptsheon/shared';
import { AgentMemoryRepo, MemoryOwnerError, type MemoryOwner } from '../src/repos/agent-memory.js';
import { AgentMemoryService, MEMORY_RECALL_LIMIT } from '../src/application/agent-memory-service.js';
import { DurableExecutionService } from '../src/application/durable-execution-service.js';
import { ExecutionCheckpointRepo } from '../src/repos/execution-checkpoint.js';
import { ExecutionJobRepo } from '../src/repos/execution-job.js';
import { buildTestDb } from './helpers/db.js';
import { RecordingEvidence } from './helpers/executor-harness.js';

const SECRET = 'server-secret-0123456789abcdef';
const AGENT = 'a'.repeat(64);
const RUN = { organizationId: 'org1', workspaceId: 'ws1', agentHash: AGENT };

function specification(memoryPolicy: AgentSpecification['memoryPolicy']): AgentSpecification {
  return AgentSpecificationSchema.parse({
    role: 'Assistant', objective: 'Answer.', prompt: { system: 'Be concise.' },
    modelPolicy: { provider: 'anthropic', model: 'claude-haiku-5-5' }, lifecycle: { owner: 'test-team' }, memoryPolicy,
  });
}

/** An executor trace whose one node completed with `output`. */
function trace(output: string, tainted = false): unknown {
  return { status: 'completed', totalTokens: 0, totalCost: 0, totalLatencyMs: 1, nodeResults: { root: { nodeId: 'root', status: 'completed', output, ...(tainted ? { tainted } : {}) } } };
}

describe('agent memory', () => {
  let db: Database.Database;
  let clock: Date;
  let memory: AgentMemoryService;
  const persistent: MemoryOwner = { ...RUN, scope: 'persistent', actorId: null };

  beforeEach(() => {
    db = buildTestDb();
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org1', 'One', 'one', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org2', 'Two', 'two', '2026-01-01', '2026-01-01')").run();
    clock = new Date('2026-12-12T00:00:00Z');
    memory = new AgentMemoryService(new AgentMemoryRepo(db), [SECRET], () => clock);
  });
  afterEach(() => db.close());

  it('keeps nothing for an agent without memory, or for session memory with no caller', () => {
    expect(memory.ownerOf(specification({ mode: 'none', retentionSeconds: 0 }), { ...RUN, actorId: 'user1' })).toBeUndefined();
    expect(memory.ownerOf(specification({ mode: 'session', retentionSeconds: 0 }), { ...RUN, actorId: null })).toBeUndefined();
    expect(() => new AgentMemoryRepo(db).recall({ ...RUN, scope: 'session', actorId: null }, clock.toISOString(), 1)).toThrow(MemoryOwnerError);
  });

  it('reads back what earlier runs kept, oldest first, newest few only', () => {
    for (let run = 1; run <= MEMORY_RECALL_LIMIT + 2; run++) {
      clock = new Date(Date.UTC(2026, 11, 12, 0, run));
      expect(memory.remember(persistent, `run-${run}`, trace(`answer ${run}`), 0)).toMatchObject({ stored: true, status: 'kept' });
    }
    expect(memory.recall(persistent)).toEqual([3, 4, 5, 6, 7].map((run) => `answer ${run}`));
  });

  it('stores a run once, however often it is offered', () => {
    memory.remember(persistent, 'run-1', trace('first'), 0);
    memory.remember(persistent, 'run-1', trace('second'), 0);
    expect(memory.recall(persistent)).toEqual(['first']);
  });

  it('shares persistent memory across callers and keeps session memory to its caller', () => {
    const alice = memory.ownerOf(specification({ mode: 'session', retentionSeconds: 0 }), { ...RUN, actorId: 'alice' })!;
    const bob = memory.ownerOf(specification({ mode: 'session', retentionSeconds: 0 }), { ...RUN, actorId: 'bob' })!;
    memory.remember(alice, 'run-a', trace('alice only'), 0);
    memory.remember(persistent, 'run-p', trace('for everyone'), 0);

    expect(memory.recall(alice)).toEqual(['alice only']);
    expect(memory.recall(bob)).toEqual([]);
    expect(memory.recall(persistent)).toEqual(['for everyone']);
    expect(memory.recall({ ...persistent, agentHash: 'b'.repeat(64) })).toEqual([]);
    expect(memory.recall({ ...persistent, organizationId: 'org2' })).toEqual([]);
  });

  it('quarantines the output of a run that read flagged content and never reads it back', () => {
    expect(memory.remember(persistent, 'run-1', trace('poisoned', true), 0)).toMatchObject({ stored: true, status: 'quarantined' });
    expect(memory.recall(persistent)).toEqual([]);
  });

  it('refuses output that contains a server secret, and output that is empty', () => {
    expect(memory.remember(persistent, 'run-1', trace(`key ${SECRET}`), 0)).toEqual({ stored: false, reason: 'secret' });
    expect(memory.remember(persistent, 'run-2', trace(''), 0)).toEqual({ stored: false, reason: 'no-output' });
    expect(memory.remember(persistent, 'run-3', { malformed: true }, 0)).toEqual({ stored: false, reason: 'no-output' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM agent_memories').get()).toEqual({ n: 0 });
  });

  it('stops reading a memory once its retention ends, and deletes it at the next write', () => {
    memory.remember(persistent, 'run-1', trace('short-lived'), 60);
    clock = new Date(clock.getTime() + 61_000);
    expect(memory.recall(persistent)).toEqual([]);
    memory.remember(persistent, 'run-2', trace('next'), 60);
    expect(db.prepare('SELECT execution_id FROM agent_memories').all()).toEqual([{ execution_id: 'run-2' }]);
  });

  it('never reads back a memory whose content no longer matches the run it came from', () => {
    memory.remember(persistent, 'run-1', trace('original'), 0);
    db.prepare("UPDATE agent_memories SET content = 'altered' WHERE execution_id = 'run-1'").run();
    expect(memory.recall(persistent)).toEqual([]);
  });

  it('hands a run what earlier runs of the agent kept and records each write as evidence', async () => {
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws1', 'Workspace', '', 'org1', '2026-01-01', '2026-01-01')").run();
    const evidence = new RecordingEvidence();
    const handed: Array<readonly string[] | undefined> = [];
    const outputs = ['first answer', 'second answer'];
    const spec = specification({ mode: 'persistent', retentionSeconds: 0 });
    const service = new DurableExecutionService(
      new ExecutionJobRepo(db),
      { get: async () => ({ hash: AGENT, workspaceId: 'ws1', schemaVersion: '1.0', parentHash: null, author: 'test', changeReason: 'test', status: 'published' as const, createdAt: '2026-01-01', publishedAt: '2026-01-01', specification: spec }) },
      {
        execute: async (_hash, _manifest, options) => {
          handed.push(options.memory);
          return trace(outputs[handed.length - 1] ?? '');
        },
      },
      new ExecutionCheckpointRepo(db),
      undefined, undefined, evidence, undefined, undefined, undefined, 0, Math.random, undefined, undefined,
      memory,
    );
    const worker = service.createWorker({ workerId: 'memory-test', pollMs: 2, leaseMs: 500, maxBackoffMs: 1, random: () => 0 });
    worker.start();
    for (const key of ['first', 'second']) {
      const job = service.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: AGENT, inputs: {}, idempotencyKey: key });
      await service.waitForEnd('org1', job.id, undefined, 2);
    }
    await worker.stop();

    expect(handed).toEqual([undefined, ['first answer']]);
    expect(evidence.payloads('memory.written')).toEqual([
      { scope: 'persistent', stored: true, status: 'kept', outputHash: expect.any(String) },
      { scope: 'persistent', stored: true, status: 'kept', outputHash: expect.any(String) },
    ]);
    expect(JSON.stringify(evidence.events)).not.toContain('first answer');
  });
});
