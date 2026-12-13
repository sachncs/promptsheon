import Fastify, { type FastifyRequest } from 'fastify';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, type MigrationSql } from '@promptsheon/shared';
import { ExecutionJobRepo } from '../src/repos/execution-job.js';
import { ExecutionCheckpointRepo } from '../src/repos/execution-checkpoint.js';
import { DurableExecutionService } from '../src/application/durable-execution-service.js';
import { registerExecutionJobRoutes } from '../src/routes/execution-jobs.js';
import { WorkspaceRepo } from '../src/repos/workspace.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { registerInboxRoutes } from '../src/routes/inbox.js';
import { InboxService } from '../src/application/inbox-service.js';
import { AuditChain } from '../src/audit/chain.js';
import type { OrgRole } from '@promptsheon/shared';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'shared', 'db', 'migrations');
const migrations: MigrationSql[] = readdirSync(migrationsDir)
  .filter((file) => file.endsWith('.up.sql'))
  .map((file) => ({ version: Number.parseInt(file.split('_')[0] ?? '0', 10), name: file, up: readFileSync(join(migrationsDir, file), 'utf8') }))
  .sort((left, right) => left.version - right.version);

describe('execution job routes', () => {
  let db: Database.Database;
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, migrations);
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org1', 'One', 'one', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('11111111-1111-4111-8111-111111111111', 'Workspace', '', 'org1', '2026-01-01', '2026-01-01')").run();
    const service = new DurableExecutionService(
      new ExecutionJobRepo(db),
      { get: async () => { throw new Error('not used'); } },
      { execute: async () => ({}) },
      new ExecutionCheckpointRepo(db),
    );
    app = Fastify();
    app.addHook('preHandler', async (request: FastifyRequest) => {
      request.orgContext = { userId: 'user1', orgId: 'org1', role: 'admin' };
    });
    registerErrorHandler(app);
    registerExecutionJobRoutes(app, { service, workspaceRepo: new WorkspaceRepo(db), auditChain: new AuditChain(db) });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('enqueues and returns the same job for a duplicate request', async () => {
    const payload = {
      agentHash: 'a'.repeat(64),
      inputs: { question: 'hello' },
      idempotencyKey: 'request-1',
    };
    const url = '/api/workspaces/11111111-1111-4111-8111-111111111111/execution-jobs';
    const first = await app.inject({ method: 'POST', url, payload });
    const second = await app.inject({ method: 'POST', url, payload });
    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(202);
    expect(first.json().id).toBe(second.json().id);
    const fetched = await app.inject({ method: 'GET', url: `${url}/${first.json().id}` });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json().state).toBe('queued');
  });

  it('rejects missing organization context', async () => {
    const unauthenticated = Fastify();
    const service = new DurableExecutionService(new ExecutionJobRepo(db), { get: async () => { throw new Error('should not get'); } }, { execute: async () => ({}) }, new ExecutionCheckpointRepo(db));
    registerExecutionJobRoutes(unauthenticated, { service, workspaceRepo: new WorkspaceRepo(db), auditChain: new AuditChain(db) });
    const response = await unauthenticated.inject({ method: 'GET', url: `/api/workspaces/11111111-1111-4111-8111-111111111111/execution-jobs/${crypto.randomUUID()}` });
    expect(response.statusCode).toBe(401);
    await unauthenticated.close();
  });

  it('returns organization-scoped queue metrics', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/execution-jobs/metrics' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      queued: 0,
      running: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      timedOut: 0,
      partiallyCompleted: 0,
      oldestQueuedAt: null,
    });
  });

  it('resumes a paused job into the queue, and refuses one that is not paused', async () => {
    const workspace = '11111111-1111-4111-8111-111111111111';
    const create = await app.inject({ method: 'POST', url: `/api/workspaces/${workspace}/execution-jobs`, payload: { agentHash: 'a'.repeat(64), inputs: {}, idempotencyKey: 'pause' } });
    const jobId: string = create.json().id;
    const resume = () => app.inject({ method: 'POST', url: `/api/workspaces/${workspace}/execution-jobs/${jobId}/resume` });

    const early = await resume();
    expect(early.statusCode).toBe(409);
    expect(early.json()).toEqual({ error: { code: 'APP_ERROR', message: `execution ${jobId} is queued, not paused` } });

    const jobs = new ExecutionJobRepo(db);
    const claimed = jobs.claimNext('worker-1', 60_000);
    jobs.pause('org1', jobId, { owner: 'worker-1', attempt: claimed?.attempts ?? 0 }, 'drifted');
    const resumed = await resume();
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json()).toMatchObject({ id: jobId, state: 'queued' });

    const foreign = await app.inject({ method: 'POST', url: `/api/workspaces/22222222-2222-4222-8222-222222222222/execution-jobs/${jobId}/resume` });
    expect(foreign.statusCode).toBe(404);
  });

  it('returns a conflict for an idempotency key with different content', async () => {
    const url = '/api/workspaces/11111111-1111-4111-8111-111111111111/execution-jobs';
    const first = await app.inject({ method: 'POST', url, payload: { agentHash: 'a'.repeat(64), inputs: {}, idempotencyKey: 'conflict' } });
    const second = await app.inject({ method: 'POST', url, payload: { agentHash: 'b'.repeat(64), inputs: {}, idempotencyKey: 'conflict' } });
    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(409);
    expect(second.json().error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('does not expose a job through a different workspace path', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/api/workspaces/11111111-1111-4111-8111-111111111111/execution-jobs',
      payload: { agentHash: 'a'.repeat(64), inputs: {}, idempotencyKey: 'workspace-scope' },
    });
    const jobId = create.json().id as string;
    const response = await app.inject({
      method: 'GET',
      url: `/api/workspaces/22222222-2222-4222-8222-222222222222/execution-jobs/${jobId}`,
    });
    expect(response.statusCode).toBe(404);
  });

  it('lists a job\'s attempts in its workspace and hides them through another', async () => {
    const workspace = '11111111-1111-4111-8111-111111111111';
    const create = await app.inject({
      method: 'POST',
      url: `/api/workspaces/${workspace}/execution-jobs`,
      payload: { agentHash: 'a'.repeat(64), inputs: {}, idempotencyKey: 'attempts' },
    });
    const jobId = create.json().id as string;
    new ExecutionJobRepo(db).claimNext('worker-1', 60_000);

    const listed = await app.inject({ method: 'GET', url: `/api/workspaces/${workspace}/execution-jobs/${jobId}/attempts` });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toMatchObject({ attempts: [{ attempt: 1, workerId: 'worker-1', outcome: null, endedAt: null }] });

    const foreign = await app.inject({ method: 'GET', url: `/api/workspaces/22222222-2222-4222-8222-222222222222/execution-jobs/${jobId}/attempts` });
    expect(foreign.statusCode).toBe(404);
  });
});

describe('inbox routes', () => {
  let db: Database.Database;
  let app: ReturnType<typeof Fastify>;
  let jobs: ExecutionJobRepo;
  let role: OrgRole;
  let orgId: string;

  /** A manifest run of org1, claimed and paused by a watchdog. */
  const pausedRun = (id: string, reason: string): void => {
    jobs.enqueue({ id, organizationId: 'org1', manifestRun: { manifestHash: 'm'.repeat(64), environment: 'dev', releaseId: null, preview: false, traceId: null }, inputHash: 'h', inputJson: '{}', idempotencyKey: id });
    const claimed = jobs.claimNext('worker-1', 60_000);
    if (claimed?.id !== id) throw new Error('the run was not claimed');
    jobs.pause('org1', id, { owner: 'worker-1', attempt: claimed.attempts }, reason);
  };

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, migrations);
    for (const org of ['org1', 'org2']) db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, '2026-01-01', '2026-01-01')").run(org, org, org);
    db.prepare("INSERT INTO users (id, email, name, created_at, updated_at) VALUES ('user1', 'user1@example.com', 'User', '2026-01-01', '2026-01-01')").run();
    jobs = new ExecutionJobRepo(db);
    const service = new DurableExecutionService(jobs, { get: async () => { throw new Error('not used'); } }, { execute: async () => ({}) }, new ExecutionCheckpointRepo(db));
    role = 'editor';
    orgId = 'org1';
    app = Fastify();
    app.addHook('preHandler', async (request: FastifyRequest) => {
      request.orgContext = { userId: 'user1', orgId, role };
    });
    registerErrorHandler(app);
    registerInboxRoutes(app, new InboxService(service, new AuditChain(db)));
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('lists the organization\'s paused runs with why each paused, and shows them to no other organization', async () => {
    pausedRun('run-1', 'drifted from intent i-1: replied to a customer');
    jobs.enqueue({ id: 'run-2', organizationId: 'org1', manifestRun: { manifestHash: 'n'.repeat(64), environment: 'dev', releaseId: null, preview: false, traceId: null }, inputHash: 'h', inputJson: '{}', idempotencyKey: 'run-2' });

    const listed = await app.inject({ method: 'GET', url: '/api/inbox' });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().items).toEqual([expect.objectContaining({
      kind: 'paused-run', id: 'run-1', jobKind: 'manifest-run', reason: 'drifted from intent i-1: replied to a customer',
      manifestHash: 'm'.repeat(64), workspaceId: null, agentHash: null, pausedAt: expect.any(String),
    })]);

    orgId = 'org2';
    expect((await app.inject({ method: 'GET', url: '/api/inbox' })).json().items).toEqual([]);
    expect((await app.inject({ method: 'POST', url: '/api/inbox/runs/run-1/resume' })).statusCode).toBe(404);
  });

  it('resumes or cancels a paused run once, audits who decided, and refuses viewers', async () => {
    pausedRun('run-1', 'drifted');
    pausedRun('run-2', 'drifted');

    role = 'viewer';
    expect((await app.inject({ method: 'POST', url: '/api/inbox/runs/run-1/resume' })).statusCode).toBe(403);
    role = 'editor';

    const resumed = await app.inject({ method: 'POST', url: '/api/inbox/runs/run-1/resume' });
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json()).toMatchObject({ id: 'run-1', state: 'queued' });
    const again = await app.inject({ method: 'POST', url: '/api/inbox/runs/run-1/cancel' });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: { code: 'APP_ERROR', message: 'execution run-1 is queued, not paused' } });

    const cancelled = await app.inject({ method: 'POST', url: '/api/inbox/runs/run-2/cancel' });
    expect(cancelled.json()).toMatchObject({ id: 'run-2', state: 'cancelled' });
    expect((await app.inject({ method: 'POST', url: '/api/inbox/runs/run-2/approve' })).statusCode).toBe(422);
    expect((await app.inject({ method: 'GET', url: '/api/inbox' })).json().items).toEqual([]);

    const audit = db.prepare('SELECT user_id, action, resource_kind, resource_id FROM audit_entries ORDER BY rowid').all();
    expect(audit).toEqual([
      { user_id: 'user1', action: 'execution.resumed', resource_kind: 'execution-job', resource_id: 'run-1' },
      { user_id: 'user1', action: 'execution.cancelled', resource_kind: 'execution-job', resource_id: 'run-2' },
    ]);
  });
});
