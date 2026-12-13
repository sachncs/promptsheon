import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DurableExecutionService } from '../src/application/durable-execution-service.js';
import { AuditChain } from '../src/audit/chain.js';
import { ExecutionCheckpointRepo } from '../src/repos/execution-checkpoint.js';
import { ExecutionJobRepo } from '../src/repos/execution-job.js';
import { WorkspaceRepo } from '../src/repos/workspace.js';
import { registerExecutionJobRoutes } from '../src/routes/execution-jobs.js';
import { asMember, buildEnforcedTestDb, memberApp, seedOrg, type SeededOrg } from './helpers/member-app.js';

const WORKER = 'worker-1';
/** The member every request acts as: the user `testOrgContext` names. */
const MEMBER = 'u-test';
const LEASE_MS = 60_000;

/**
 * Behaviour of `POST /api/workspaces/:workspaceId/execution-jobs/:id/cancel`:
 * which states a cancel moves a job out of, that an ended job stays as it
 * ended, and that a job outside the caller's workspace or organization is
 * never reached, and that a cancel records who made it on the job and in the
 * audit chain. No job runs: the service has no worker, and its executor
 * would fail the test if it were called.
 */
describe('POST /api/workspaces/:workspaceId/execution-jobs/:id/cancel', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let jobs: ExecutionJobRepo;
  let service: DurableExecutionService;
  let ours: SeededOrg;
  let theirs: SeededOrg;
  let otherWorkspace: string;

  const enqueue = (org: SeededOrg, key: string, workspaceId = org.workspaceId) => service.enqueue({
    organizationId: org.orgId,
    actorId: 'user-1',
    workspaceId,
    agentHash: 'a'.repeat(64),
    inputs: { question: key },
    idempotencyKey: key,
  });
  const cancel = (workspaceId: string, id: string, org: SeededOrg = ours, role: 'viewer' | 'editor' | 'approver' | 'admin' = 'editor') =>
    app.inject({ method: 'POST', url: `/api/workspaces/${workspaceId}/execution-jobs/${id}/cancel`, headers: asMember(org.orgId, role) });
  const stateOf = (id: string) => (db.prepare('SELECT state FROM execution_jobs WHERE id = ?').get(id) as { state: string }).state;
  const auditEntries = () => db.prepare('SELECT user_id, action, resource_kind, resource_id, organization_id, details FROM audit_entries ORDER BY rowid').all();

  beforeEach(async () => {
    db = buildEnforcedTestDb();
    ours = seedOrg(db, 1);
    theirs = seedOrg(db, 2);
    otherWorkspace = '00000000-0000-4000-8002-000000000099';
    db.prepare("INSERT INTO users (id, email, name, org_id, created_at, updated_at) VALUES (?, 'member@example.test', 'Member', ?, '2026-01-01', '2026-01-01')").run(MEMBER, ours.orgId);
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES (?, 'Second', '', ?, '2026-01-01', '2026-01-01')").run(otherWorkspace, ours.orgId);
    jobs = new ExecutionJobRepo(db);
    service = new DurableExecutionService(
      jobs,
      { get: async () => { throw new Error('no specification is read by a cancel'); } },
      { execute: async () => { throw new Error('no job runs in this test'); } },
      new ExecutionCheckpointRepo(db),
    );
    app = await memberApp((instance) => registerExecutionJobRoutes(instance, { service, workspaceRepo: new WorkspaceRepo(db), auditChain: new AuditChain(db) }));
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('cancels a queued job so it never runs', async () => {
    const job = enqueue(ours, 'queued');

    const response = await cancel(ours.workspaceId, job.id);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ id: job.id, state: 'cancelled', completedAt: expect.any(String) });
    expect(stateOf(job.id)).toBe('cancelled');
    expect(jobs.claimNext(WORKER, LEASE_MS)).toBeNull();
  });

  it('cancels a running job, ending its attempt as cancelled and releasing its lease', async () => {
    const job = enqueue(ours, 'running');
    expect(jobs.claimNext(WORKER, LEASE_MS)?.id).toBe(job.id);

    const response = await cancel(ours.workspaceId, job.id);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ state: 'cancelled' });
    expect(jobs.listAttempts(ours.orgId, job.id)).toEqual([expect.objectContaining({ attempt: 1, outcome: 'cancelled', endedAt: expect.any(String) })]);
    expect(jobs.holdsLease(ours.orgId, job.id, { owner: WORKER, attempt: 1 })).toBe(false);
  });

  it('cancels a paused job instead of letting it resume', async () => {
    const job = enqueue(ours, 'paused');
    jobs.claimNext(WORKER, LEASE_MS);
    jobs.pause(ours.orgId, job.id, { owner: WORKER, attempt: 1 }, 'waiting for a person');

    const response = await cancel(ours.workspaceId, job.id);

    expect(response.statusCode).toBe(200);
    expect(stateOf(job.id)).toBe('cancelled');
    const resumed = await app.inject({ method: 'POST', url: `/api/workspaces/${ours.workspaceId}/execution-jobs/${job.id}/resume`, headers: asMember(ours.orgId, 'editor') });
    expect(resumed.statusCode).toBe(409);
  });

  it('records who cancelled the job on it and in one audit entry', async () => {
    const job = enqueue(ours, 'audited');
    jobs.claimNext(WORKER, LEASE_MS);

    const response = await cancel(ours.workspaceId, job.id);

    expect(response.statusCode).toBe(200);
    expect(jobs.cancelledBy(ours.orgId, job.id)).toBe(MEMBER);
    expect(auditEntries()).toEqual([{
      user_id: MEMBER,
      action: 'execution.cancelled',
      resource_kind: 'execution-job',
      resource_id: job.id,
      organization_id: ours.orgId,
      details: JSON.stringify({ organizationId: ours.orgId, workspaceId: ours.workspaceId, from: 'running', state: 'cancelled' }),
    }]);
  });

  it('audits nothing for a job that had already ended, or one the caller cannot reach', async () => {
    const done = enqueue(ours, 'ended');
    jobs.claimNext(WORKER, LEASE_MS);
    jobs.transition(ours.orgId, done.id, 'running', 'completed', { resultJson: '{}', lease: { owner: WORKER, attempt: 1 } });
    const twice = enqueue(ours, 'cancel-twice');
    const foreign = enqueue(theirs, 'unreachable');

    await cancel(ours.workspaceId, done.id);
    await cancel(ours.workspaceId, twice.id);
    await cancel(ours.workspaceId, twice.id);
    await cancel(ours.workspaceId, foreign.id, ours, 'admin');

    expect(jobs.cancelledBy(ours.orgId, done.id)).toBeNull();
    expect(auditEntries()).toEqual([expect.objectContaining({ action: 'execution.cancelled', resource_id: twice.id })]);
  });

  it('leaves a finished job as it finished, answering with it unchanged', async () => {
    const job = enqueue(ours, 'done');
    jobs.claimNext(WORKER, LEASE_MS);
    const completed = jobs.transition(ours.orgId, job.id, 'running', 'completed', { resultJson: '{"answer":42}', lease: { owner: WORKER, attempt: 1 } });

    const response = await cancel(ours.workspaceId, job.id);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ id: job.id, state: 'completed', completedAt: completed.completedAt });
    expect(stateOf(job.id)).toBe('completed');
    expect(jobs.listAttempts(ours.orgId, job.id)).toEqual([expect.objectContaining({ outcome: 'completed' })]);
  });

  it('is idempotent: a second cancel answers with the job already cancelled', async () => {
    const job = enqueue(ours, 'twice');
    const first = await cancel(ours.workspaceId, job.id);
    const second = await cancel(ours.workspaceId, job.id);

    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
  });

  it('answers 404 for another organization\'s job and leaves it queued', async () => {
    const foreign = enqueue(theirs, 'foreign');

    const viaOurWorkspace = await cancel(ours.workspaceId, foreign.id, ours, 'admin');
    const viaTheirWorkspace = await cancel(theirs.workspaceId, foreign.id, ours, 'admin');

    for (const response of [viaOurWorkspace, viaTheirWorkspace]) {
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: expect.any(String) } });
    }
    expect(stateOf(foreign.id)).toBe('queued');
  });

  it('answers 404 for the organization\'s job named under another of its workspaces, and leaves it queued', async () => {
    const job = enqueue(ours, 'elsewhere', otherWorkspace);

    const response = await cancel(ours.workspaceId, job.id);

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'execution job not found' } });
    expect(stateOf(job.id)).toBe('queued');
  });

  it('answers 404 for an id with no job', async () => {
    const response = await cancel(ours.workspaceId, '00000000-0000-4000-8000-0000000000ff');
    expect(response.statusCode).toBe(404);
  });

  it('rejects a job or workspace id that is not a UUID', async () => {
    const job = enqueue(ours, 'valid');
    for (const [workspaceId, id] of [[ours.workspaceId, 'not-a-uuid'], ['not-a-uuid', job.id]] as const) {
      const response = await cancel(workspaceId, id);
      expect(response.statusCode).toBe(422);
      expect(response.json().error).toMatchObject({ code: 'VALIDATION_ERROR', message: expect.any(String) });
    }
    expect(stateOf(job.id)).toBe('queued');
  });

  it('refuses a viewer and leaves the job queued', async () => {
    const job = enqueue(ours, 'viewer');

    const response = await cancel(ours.workspaceId, job.id, ours, 'viewer');

    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('INSUFFICIENT_ROLE');
    expect(stateOf(job.id)).toBe('queued');
  });
});
