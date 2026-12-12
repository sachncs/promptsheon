import { beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { applyMigrations, type MigrationSql } from '@promptsheon/shared';
import { ExclusiveJobConflictError, ExecutionJobRepo, ExecutionQueueCapacityError } from '../src/repos/execution-job.js';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'shared', 'db', 'migrations');
const migrations: MigrationSql[] = readdirSync(migrationsDir)
  .filter((file) => file.endsWith('.up.sql'))
  .map((file) => ({
    version: Number.parseInt(file.split('_')[0] ?? '0', 10),
    name: file,
    up: readFileSync(join(migrationsDir, file), 'utf8'),
  }))
  .sort((left, right) => left.version - right.version);

describe('ExecutionJobRepo', () => {
  let db: Database.Database;
  let repo: ExecutionJobRepo;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, migrations);
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org1', 'One', 'one', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws1', 'Workspace', '', 'org1', '2026-01-01', '2026-01-01')").run();
    repo = new ExecutionJobRepo(db);
  });

  it('deduplicates an idempotency key and rejects a conflicting request', () => {
    const first = repo.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: 'a'.repeat(64), inputHash: 'i'.repeat(64), inputJson: '{}', idempotencyKey: 'request-1' });
    const duplicate = repo.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: 'a'.repeat(64), inputHash: 'i'.repeat(64), inputJson: '{}', idempotencyKey: 'request-1' });
    expect(duplicate.id).toBe(first.id);
    expect(() => repo.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: 'b'.repeat(64), inputHash: 'i'.repeat(64), inputJson: '{}', idempotencyKey: 'request-1' })).toThrow(/different execution request/);
  });

  it('claims, transitions, and enforces lifecycle rules', () => {
    const queued = repo.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: 'a'.repeat(64), inputHash: 'i'.repeat(64), inputJson: '{"x":1}', idempotencyKey: 'request-2' });
    const running = repo.claimNext('worker-1', 10_000);
    expect(running?.id).toBe(queued.id);
    expect(running?.state).toBe('running');
    expect(running?.attempts).toBe(1);
    const completed = repo.transition('org1', queued.id, 'running', 'completed', { resultJson: '{"ok":true}' });
    expect(completed.resultJson).toBe('{"ok":true}');
    expect(() => repo.transition('org1', queued.id, 'completed', 'running')).toThrow(/invalid execution transition/);
    expect(repo.cancel('org1', queued.id).state).toBe('completed');
  });

  it('reports no start time for a job handed back before it ever ran, and keeps a real start across a later hand-back', () => {
    const job = repo.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: 'a'.repeat(64), inputHash: 'i'.repeat(64), inputJson: '{}', idempotencyKey: 'released', maxAttempts: 3 });
    const lease = (owner: string) => ({ owner, attempt: repo.get('org1', job.id).attempts });

    // Claimed while its organization was saturated and handed straight back: it never ran.
    repo.claimNext('worker-a', 60_000);
    expect(repo.releaseClaim('org1', job.id, lease('worker-a'), new Date(0).toISOString()).startedAt).toBeNull();

    // It runs, is retried, and its retry is handed back: the first real start stays.
    const started = repo.claimNext('worker-a', 60_000)!.startedAt;
    repo.transition('org1', job.id, 'running', 'queued', { error: 'retry', lease: lease('worker-a'), availableAt: new Date(0).toISOString() });
    repo.claimNext('worker-b', 60_000);
    expect(repo.releaseClaim('org1', job.id, lease('worker-b'), new Date(0).toISOString()).startedAt).toBe(started);
  });

  it('keeps every attempt with its worker, outcome and error instead of overwriting them', () => {
    const job = repo.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: 'a'.repeat(64), inputHash: 'i'.repeat(64), inputJson: '{}', idempotencyKey: 'history', maxAttempts: 5 });
    const lease = (owner: string) => ({ owner, attempt: repo.get('org1', job.id).attempts });

    // Attempt 1 fails and is retried.
    repo.claimNext('worker-a', 60_000);
    repo.transition('org1', job.id, 'running', 'queued', { error: 'provider overloaded', lease: lease('worker-a'), availableAt: new Date(0).toISOString() });
    // Attempt 2 is released without counting (organization saturated), then claimed again as attempt 2.
    repo.claimNext('worker-b', 60_000);
    repo.releaseClaim('org1', job.id, lease('worker-b'), new Date(0).toISOString());
    repo.claimNext('worker-b', 1);
    // Its lease expires and worker-c takes the job over as attempt 3, which completes.
    db.prepare("UPDATE execution_jobs SET lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(job.id);
    repo.claimNext('worker-c', 60_000);
    repo.transition('org1', job.id, 'running', 'completed', { resultJson: '{}', lease: lease('worker-c') });

    const attempts = repo.listAttempts('org1', job.id);
    expect(attempts.map(({ attempt, workerId, outcome, error }) => ({ attempt, workerId, outcome, error }))).toEqual([
      { attempt: 1, workerId: 'worker-a', outcome: 'retried', error: 'provider overloaded' },
      { attempt: 2, workerId: 'worker-b', outcome: 'lease-expired', error: 'worker lease expired' },
      { attempt: 3, workerId: 'worker-c', outcome: 'completed', error: null },
    ]);
    expect(attempts.every((attempt) => attempt.endedAt !== null)).toBe(true);
    expect(repo.listAttempts('org-other', job.id)).toEqual([]);
  });

  it('admits one unfinished job per exclusive key and organization, and frees the key when the job ends', () => {
    db.prepare("INSERT OR IGNORE INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org2', 'Two', 'two', '2026-01-01', '2026-01-01')").run();
    const evolution = (organizationId: string, key: string) => repo.enqueue({
      organizationId,
      goalEvolution: { manifestHash: 'h', maxIterations: 1, cooldownMs: 0, costBudget: 1 },
      exclusiveKey: 'goal-evolution:h',
      inputHash: 'e'.repeat(64),
      inputJson: '{}',
      idempotencyKey: key,
      maxAttempts: 1,
    });
    const first = evolution('org1', 'first');
    expect(first).toMatchObject({ kind: 'goal-evolution', goalEvolution: { manifestHash: 'h' }, workspaceId: null });
    expect(() => evolution('org1', 'second')).toThrow(ExclusiveJobConflictError);
    // The key is per organization: another organization's evolution of the same content runs.
    expect(evolution('org2', 'other-org').state).toBe('queued');

    repo.cancel('org1', first.id);
    expect(evolution('org1', 'after-cancel').state).toBe('queued');
  });

  it('records a cancelled attempt and an attempt ended by the expiry sweep', () => {
    const cancelled = repo.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: 'a'.repeat(64), inputHash: 'c'.repeat(64), inputJson: '{}', idempotencyKey: 'cancel' });
    repo.claimNext('worker-a', 60_000);
    repo.cancel('org1', cancelled.id);
    expect(repo.listAttempts('org1', cancelled.id)).toMatchObject([{ attempt: 1, outcome: 'cancelled' }]);

    const expired = repo.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: 'a'.repeat(64), inputHash: 'e'.repeat(64), inputJson: '{}', idempotencyKey: 'expire' });
    repo.claimNext('worker-a', 1);
    db.prepare("UPDATE execution_jobs SET lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(expired.id);
    repo.requeueExpired(new Date('2026-01-01T00:00:00.000Z'));
    expect(repo.listAttempts('org1', expired.id)).toMatchObject([{ attempt: 1, outcome: 'lease-expired', endedAt: '2026-01-01T00:00:00.000Z' }]);
  });

  it('requeues expired leases and fails exhausted jobs', () => {
    const retryable = repo.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: 'a'.repeat(64), inputHash: 'i'.repeat(64), inputJson: '{}', idempotencyKey: 'request-3', maxAttempts: 2 });
    const exhausted = repo.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: 'b'.repeat(64), inputHash: 'j'.repeat(64), inputJson: '{}', idempotencyKey: 'request-4', maxAttempts: 1 });
    // Leases long enough to outlive the claims; expiry is forced below.
    const first = repo.claimNext('worker-1', 60_000);
    const second = repo.claimNext('worker-1', 60_000);
    expect(first?.id).toBe(retryable.id);
    expect(second?.id).toBe(exhausted.id);
    db.prepare("UPDATE execution_jobs SET lease_expires_at = '2020-01-01T00:00:00.000Z'").run();
    expect(repo.requeueExpired(new Date('2026-01-01T00:00:00.000Z'))).toBe(1);
    expect(repo.get('org1', retryable.id).state).toBe('queued');
    expect(repo.get('org1', exhausted.id).state).toBe('failed');
  });

  it('claims the oldest claimable job, whether queued or holding an expired lease, and skips jobs not yet available', () => {
    const job = (key: string) => repo.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: key.padEnd(64, '0'), inputHash: 'i'.repeat(64), inputJson: '{}', idempotencyKey: key });
    const stale = job('stale');
    const delayed = job('delayed');
    const fresh = job('fresh');
    const at = (id: string, createdAt: string) => db.prepare('UPDATE execution_jobs SET created_at = ? WHERE id = ?').run(createdAt, id);
    at(stale.id, '2026-01-01T00:00:00.000Z');
    at(delayed.id, '2026-01-02T00:00:00.000Z');
    at(fresh.id, '2026-01-03T00:00:00.000Z');
    db.prepare("UPDATE execution_jobs SET state = 'running', lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(stale.id);
    db.prepare("UPDATE execution_jobs SET available_at = '2999-01-01T00:00:00.000Z' WHERE id = ?").run(delayed.id);

    expect(repo.claimNext('worker-1', 60_000)?.id).toBe(stale.id);
    expect(repo.claimNext('worker-1', 60_000)?.id).toBe(fresh.id);
    expect(repo.claimNext('worker-1', 60_000)).toBeNull();
  });

  it('honours excluded organizations on both claim paths', () => {
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org2', 'Two', 'two', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws2', 'Workspace', '', 'org2', '2026-01-01', '2026-01-01')").run();
    const expired = repo.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: 'a'.repeat(64), inputHash: 'i'.repeat(64), inputJson: '{}', idempotencyKey: 'x1' });
    repo.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: 'b'.repeat(64), inputHash: 'i'.repeat(64), inputJson: '{}', idempotencyKey: 'x2' });
    const other = repo.enqueue({ organizationId: 'org2', workspaceId: 'ws2', agentHash: 'c'.repeat(64), inputHash: 'i'.repeat(64), inputJson: '{}', idempotencyKey: 'x3' });
    db.prepare("UPDATE execution_jobs SET state = 'running', lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(expired.id);

    expect(repo.claimNext('worker-1', 60_000, ['org1'])?.id).toBe(other.id);
    expect(repo.claimNext('worker-1', 60_000, ['org1'])).toBeNull();
  });

  it('reports queue depth and age by organization', () => {
    repo.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: 'a'.repeat(64), inputHash: 'i'.repeat(64), inputJson: '{}', idempotencyKey: 'metrics' });
    expect(repo.metrics('org1')).toMatchObject({ queued: 1, running: 0, completed: 0, oldestQueuedAt: expect.any(String) });
  });

  it('rejects new work at the organization queue limit but preserves idempotent retries', () => {
    const limited = new ExecutionJobRepo(db, 1);
    const first = limited.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: 'a'.repeat(64), inputHash: 'i'.repeat(64), inputJson: '{}', idempotencyKey: 'capacity-1' });
    expect(() => limited.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: 'b'.repeat(64), inputHash: 'j'.repeat(64), inputJson: '{}', idempotencyKey: 'capacity-2' })).toThrow(ExecutionQueueCapacityError);
    expect(limited.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: 'a'.repeat(64), inputHash: 'i'.repeat(64), inputJson: '{}', idempotencyKey: 'capacity-1' }).id).toBe(first.id);
  });

  it('rolls back the inserted job when an admission callback rejects it', () => {
    expect(() => repo.enqueue({
      organizationId: 'org1', workspaceId: 'ws1', agentHash: 'a'.repeat(64), inputHash: 'i'.repeat(64), inputJson: '{}', idempotencyKey: 'admission-rejected',
      afterInsert: () => { throw new Error('quota exceeded'); },
    })).toThrow('quota exceeded');
    expect(repo.findByIdempotency('org1', 'admission-rejected')).toBeNull();
    expect(repo.metrics('org1').queued).toBe(0);
  });

  it('claims a high-volume queue exactly once', () => {
    const jobs = Array.from({ length: 250 }, (_, index) => repo.enqueue({
      organizationId: 'org1', workspaceId: 'ws1', agentHash: 'a'.repeat(64), inputHash: String(index).padStart(64, '0'), inputJson: JSON.stringify({ index }), idempotencyKey: `load-${index}`,
    }));
    const claimed = new Set<string>();
    for (let index = 0; index < jobs.length; index++) {
      const job = repo.claimNext('load-worker', 10_000);
      expect(job).not.toBeNull();
      if (job) claimed.add(job.id);
    }
    expect(claimed.size).toBe(jobs.length);
    expect(repo.claimNext('load-worker', 10_000)).toBeNull();
  });
});

describe('ExecutionJobRepo: a model task\'s sealed endpoint key', () => {
  let db: Database.Database;
  let repo: ExecutionJobRepo;
  const sealedInput = JSON.stringify({ actorId: 'user-1', target: { model: 'm', provider: 'custom', baseUrl: 'https://llm.example.test', sealedApiKey: 'fp:sealed' }, prompt: 'p', temperature: 0 });
  const storedInput = (id: string): { target: Record<string, unknown> } => JSON.parse(repo.get('org1', id).inputJson) as { target: Record<string, unknown> };
  const modelTask = (key: string) => repo.enqueue({ organizationId: 'org1', modelTask: { task: 'playground-complete' }, inputHash: key.padEnd(64, '0'), inputJson: sealedInput, idempotencyKey: key, maxAttempts: 1 });

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, migrations);
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org1', 'One', 'one', '2026-01-01', '2026-01-01')").run();
    repo = new ExecutionJobRepo(db);
  });

  it('keeps the key while the job may still run, and erases only the key once it ends', () => {
    const job = modelTask('task-1');
    expect(repo.eraseEndedModelTaskKey('org1', job.id)).toBe(false);
    repo.claimNext('worker-1', 60_000);
    expect(repo.eraseEndedModelTaskKey('org1', job.id)).toBe(false);
    expect(storedInput(job.id).target).toHaveProperty('sealedApiKey', 'fp:sealed');

    const ended = repo.transition('org1', job.id, 'running', 'completed', { resultJson: '{}' });

    expect((JSON.parse(ended.inputJson) as { target: unknown }).target).toEqual({ model: 'm', provider: 'custom', baseUrl: 'https://llm.example.test' });
    expect(storedInput(job.id)).toMatchObject({ actorId: 'user-1', prompt: 'p', temperature: 0 });
  });

  it('erases the key of a model task failed for an expired lease, and leaves other jobs\' input alone', () => {
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws1', 'Workspace', '', 'org1', '2026-01-01', '2026-01-01')").run();
    const task = modelTask('task-2');
    const agent = repo.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: 'a'.repeat(64), inputHash: 'i'.repeat(64), inputJson: sealedInput, idempotencyKey: 'agent-1', maxAttempts: 1 });
    repo.claimNext('worker-1', 60_000);
    repo.claimNext('worker-1', 60_000);
    db.prepare("UPDATE execution_jobs SET lease_expires_at = '2020-01-01T00:00:00.000Z'").run();

    repo.requeueExpired(new Date('2026-01-01T00:00:00.000Z'));

    expect(repo.get('org1', task.id).state).toBe('failed');
    expect(storedInput(task.id).target).not.toHaveProperty('sealedApiKey');
    expect(repo.get('org1', agent.id).inputJson).toBe(sealedInput);
  });

  it('erases a sealed endpoint URL with the key, and cuts a query stored in plain text before URLs were sealed', () => {
    const withSecrets = (baseUrl: string, extra: Record<string, string>) => JSON.stringify({ actorId: 'user-1', target: { model: 'm', provider: 'custom', baseUrl, ...extra }, prompt: 'p', temperature: 0 });
    const sealedUrl = repo.enqueue({ organizationId: 'org1', modelTask: { task: 'playground-complete' }, inputHash: 'u'.repeat(64), inputJson: withSecrets('https://llm.example.test/v1', { sealedBaseUrl: 'fp:url', sealedApiKey: 'fp:key' }), idempotencyKey: 'url-1', maxAttempts: 1 });
    const plainQuery = repo.enqueue({ organizationId: 'org1', modelTask: { task: 'playground-complete' }, inputHash: 'q'.repeat(64), inputJson: withSecrets('https://llm.example.test/v1?api-key=secret#frag', {}), idempotencyKey: 'url-2', maxAttempts: 1 });

    repo.cancel('org1', sealedUrl.id);
    repo.cancel('org1', plainQuery.id);

    expect(storedInput(sealedUrl.id).target).toEqual({ model: 'm', provider: 'custom', baseUrl: 'https://llm.example.test/v1' });
    expect(storedInput(plainQuery.id).target).toEqual({ model: 'm', provider: 'custom', baseUrl: 'https://llm.example.test/v1' });
    expect(repo.eraseEndedModelTaskKey('org1', sealedUrl.id)).toBe(false);
  });
});

describe('migration 121: erase the sealed secrets of model tasks that had already ended', () => {
  const SECRET_TARGET = { model: 'm', provider: 'custom', baseUrl: 'https://llm.example.test/v1?api-key=in-query', sealedApiKey: 'fp:key', sealedBaseUrl: 'fp:url' };
  const migration121 = migrations.find((migration) => migration.version === 121);
  let db: Database.Database;
  const insert = (id: string, kind: 'model-task' | 'agent-specification', state: string, target: Record<string, unknown> | undefined): void => {
    const inputJson = JSON.stringify(target === undefined ? { actorId: 'u', document: 'd' } : { actorId: 'u', target, prompt: 'p', temperature: 0 });
    db.prepare(`
      INSERT INTO execution_jobs (id, organization_id, kind, workspace_id, agent_hash, model_task_json, input_hash, input_json, idempotency_key, state, attempts, max_attempts, available_at, created_at, completed_at)
      VALUES (?, 'org1', ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ?)
    `).run(id, kind, kind === 'agent-specification' ? 'ws1' : null, kind === 'agent-specification' ? 'a'.repeat(64) : null, kind === 'model-task' ? JSON.stringify({ task: 'playground-complete' }) : null,
      id.padEnd(64, '0'), inputJson, id, state, ['queued', 'running'].includes(state) ? null : '2026-01-01T00:00:00.000Z');
  };
  const stored = (id: string): unknown => JSON.parse((db.prepare('SELECT input_json FROM execution_jobs WHERE id = ?').get(id) as { input_json: string }).input_json);

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, migrations.filter((migration) => migration.version < 121));
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org1', 'One', 'one', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws1', 'Workspace', '', 'org1', '2026-01-01', '2026-01-01')").run();
  });

  it('erases them from every ended model task, once, and leaves jobs that may still run, and other jobs, as they were', () => {
    for (const state of ['completed', 'failed', 'cancelled', 'timed-out']) insert(`ended-${state}`, 'model-task', state, SECRET_TARGET);
    insert('queued', 'model-task', 'queued', SECRET_TARGET);
    insert('running', 'model-task', 'running', SECRET_TARGET);
    insert('agent', 'agent-specification', 'completed', SECRET_TARGET);
    insert('no-target', 'model-task', 'completed', undefined);
    insert('no-endpoint', 'model-task', 'failed', { model: 'm', provider: 'anthropic', sealedApiKey: 'fp:key' });
    const untouched = ['queued', 'running', 'agent', 'no-target'].map((id) => [id, stored(id)] as const);

    applyMigrations(db, migrations);

    for (const state of ['completed', 'failed', 'cancelled', 'timed-out']) {
      expect(stored(`ended-${state}`)).toEqual({ actorId: 'u', target: { model: 'm', provider: 'custom', baseUrl: 'https://llm.example.test/v1' }, prompt: 'p', temperature: 0 });
    }
    expect(stored('no-endpoint')).toEqual({ actorId: 'u', target: { model: 'm', provider: 'anthropic' }, prompt: 'p', temperature: 0 });
    for (const [id, input] of untouched) expect(stored(id)).toEqual(input);
    expect(migration121).toBeDefined();
    const changesBefore = (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
    db.exec(migration121?.up ?? '');
    expect((db.prepare('SELECT total_changes() AS n').get() as { n: number }).n).toBe(changesBefore);
  });
});

describe('ExecutionJobRepo: a run\'s sealed tool calls', () => {
  let db: Database.Database;
  let repo: ExecutionJobRepo;
  const SEALED = 'fp:sealed-calls';
  const agentRun = (key: string, maxAttempts = 2) => repo.enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: 'a'.repeat(64), inputHash: key.padEnd(64, '0'), inputJson: '{}', idempotencyKey: key, maxAttempts });
  const saveNode = (executionId: string, metadata: Record<string, unknown>, stepId = 'n1'): void => {
    db.prepare("INSERT INTO execution_checkpoints (execution_id, step_id, state, output, metadata, created_at) VALUES (?, ?, 'completed', 'out', ?, '2026-01-01')")
      .run(executionId, stepId, JSON.stringify(metadata));
  };
  const metadataOf = (executionId: string, stepId = 'n1'): Record<string, unknown> =>
    JSON.parse((db.prepare('SELECT metadata FROM execution_checkpoints WHERE execution_id = ? AND step_id = ?').get(executionId, stepId) as { metadata: string }).metadata) as Record<string, unknown>;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, migrations);
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org1', 'One', 'one', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org2', 'Two', 'two', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws1', 'Workspace', '', 'org1', '2026-01-01', '2026-01-01')").run();
    repo = new ExecutionJobRepo(db);
  });

  it('keeps them while the run may resume (running, paused, queued again) and erases only them once it completes', () => {
    const job = agentRun('run-1');
    saveNode(job.id, { totalTokens: 3, costUsd: 0.1, toolCalls: SEALED });
    saveNode(job.id, { tool: 'lookup' }, 'tool:n1:lookup:h:0');
    const claimed = repo.claimNext('worker-1', 60_000)!;
    repo.pause('org1', job.id, { owner: 'worker-1', attempt: claimed.attempts }, 'drift');
    repo.resume('org1', job.id);
    expect(repo.eraseEndedRunToolCalls('org1', job.id)).toBe(0);
    expect(metadataOf(job.id)).toHaveProperty('toolCalls', SEALED);

    repo.claimNext('worker-1', 60_000);
    // Another organization cannot reach the run's checkpoints.
    expect(repo.eraseEndedRunToolCalls('org2', job.id)).toBe(0);
    repo.transition('org1', job.id, 'running', 'completed', { resultJson: '{}' });

    expect(metadataOf(job.id)).toEqual({ totalTokens: 3, costUsd: 0.1 });
    expect(metadataOf(job.id, 'tool:n1:lookup:h:0')).toEqual({ tool: 'lookup' });
    expect(repo.eraseEndedRunToolCalls('org1', job.id)).toBe(0);
  });

  it('keeps them for a partially completed run, which may still run again', () => {
    const job = agentRun('run-partial');
    saveNode(job.id, { toolCalls: SEALED });
    db.prepare("UPDATE execution_jobs SET state = 'partially-completed' WHERE id = ?").run(job.id);

    expect(repo.eraseEndedRunToolCalls('org1', job.id)).toBe(0);
    expect(metadataOf(job.id)).toEqual({ toolCalls: SEALED });
  });

  it('erases them when a paused run is cancelled, so no resume is left to read them', () => {
    const job = agentRun('run-2');
    saveNode(job.id, { toolCalls: SEALED });
    const claimed = repo.claimNext('worker-1', 60_000)!;
    repo.pause('org1', job.id, { owner: 'worker-1', attempt: claimed.attempts }, 'drift');

    repo.cancel('org1', job.id);

    expect(metadataOf(job.id)).toEqual({});
  });

  it('erases them when an expired lease fails the run for good, and keeps them when it requeues the run', () => {
    const last = agentRun('run-3', 1);
    const retried = agentRun('run-4', 2);
    saveNode(last.id, { toolCalls: SEALED });
    saveNode(retried.id, { toolCalls: SEALED });
    repo.claimNext('worker-1', 60_000);
    repo.claimNext('worker-1', 60_000);
    db.prepare("UPDATE execution_jobs SET lease_expires_at = '2020-01-01T00:00:00.000Z'").run();

    repo.requeueExpired(new Date('2026-01-01T00:00:00.000Z'));

    expect(repo.get('org1', last.id).state).toBe('failed');
    expect(metadataOf(last.id)).toEqual({});
    expect(repo.get('org1', retried.id).state).toBe('queued');
    expect(metadataOf(retried.id)).toEqual({ toolCalls: SEALED });
  });
});

describe('migration 124: tool calls kept in plain text in node checkpoints', () => {
  const PLAIN_CALLS = [{ tool: 'lookup', args: { email: 'person@example.test' }, result: { found: true } }];
  const migration124 = migrations.find((migration) => migration.version === 124);
  let db: Database.Database;
  const insertJob = (id: string, state: string): void => {
    db.prepare(`
      INSERT INTO execution_jobs (id, organization_id, kind, workspace_id, agent_hash, input_hash, input_json, idempotency_key, state, attempts, max_attempts, available_at, created_at, completed_at)
      VALUES (?, 'org1', 'agent-specification', 'ws1', ?, ?, '{}', ?, ?, 1, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ?)
    `).run(id, 'a'.repeat(64), id.padEnd(64, '0'), id, state, ['queued', 'running', 'paused', 'partially-completed'].includes(state) ? null : '2026-01-01T00:00:00.000Z');
  };
  const insertNode = (executionId: string, metadata: Record<string, unknown>): void => {
    db.prepare("INSERT INTO execution_checkpoints (execution_id, step_id, state, output, metadata, created_at) VALUES (?, 'n1', 'completed', 'out', ?, '2026-01-01')")
      .run(executionId, JSON.stringify(metadata));
  };
  const stored = (executionId: string): string =>
    (db.prepare("SELECT metadata FROM execution_checkpoints WHERE execution_id = ? AND step_id = 'n1'").get(executionId) as { metadata: string }).metadata;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, migrations.filter((migration) => migration.version < 124));
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org1', 'One', 'one', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws1', 'Workspace', '', 'org1', '2026-01-01', '2026-01-01')").run();
  });

  it('erases them from ended runs, replaces them with null in runs that may resume, leaves sealed ones alone, and changes nothing when run again', () => {
    for (const state of ['completed', 'failed', 'cancelled', 'timed-out']) {
      insertJob(`ended-${state}`, state);
      insertNode(`ended-${state}`, { costUsd: 1, toolCalls: PLAIN_CALLS });
    }
    for (const state of ['queued', 'running', 'paused', 'partially-completed']) {
      insertJob(`open-${state}`, state);
      insertNode(`open-${state}`, { costUsd: 1, toolCalls: PLAIN_CALLS });
    }
    insertJob('sealed', 'paused');
    insertNode('sealed', { costUsd: 1, toolCalls: 'fp:sealed' });

    applyMigrations(db, migrations);

    for (const state of ['completed', 'failed', 'cancelled', 'timed-out']) expect(JSON.parse(stored(`ended-${state}`))).toEqual({ costUsd: 1 });
    for (const state of ['queued', 'running', 'paused', 'partially-completed']) expect(JSON.parse(stored(`open-${state}`))).toEqual({ costUsd: 1, toolCalls: null });
    expect(JSON.parse(stored('sealed'))).toEqual({ costUsd: 1, toolCalls: 'fp:sealed' });
    const everything = (db.prepare('SELECT group_concat(metadata) AS all_metadata FROM execution_checkpoints').get() as { all_metadata: string }).all_metadata;
    expect(everything).not.toContain('person@example.test');
    expect(migration124).toBeDefined();
    const changesBefore = (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
    db.exec(migration124?.up ?? '');
    expect((db.prepare('SELECT total_changes() AS n').get() as { n: number }).n).toBe(changesBefore);
  });
});
