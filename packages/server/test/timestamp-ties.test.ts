import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { buildTestDb } from './helpers/db.js';
import { seedTenant, type SeededTenant } from './tenancy-fixtures.js';
import { MembershipRepo, OrgRepo } from '../src/repos/org.js';
import { UserRepo } from '../src/repos/user.js';
import { DecisionStore } from '../src/repos/decisions.js';
import { ExecutionRepo } from '../src/repos/execution.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { TraceRepo } from '../src/repos/trace.js';
import { ExecutionJobRepo } from '../src/repos/execution-job.js';

/**
 * Rows written within one millisecond share their timestamp, and their ids
 * are random UUIDs, so neither says which came first. Each test inserts rows
 * with one shared timestamp and ids chosen to sort against the order they were
 * written in: a query that breaks the tie on id picks the wrong row every
 * time, and only one that breaks it on insertion order picks the right one.
 */
const AT = '2030-01-01T00:00:00.000Z';
const PAST = '2020-01-01T00:00:00.000Z';

describe('rows that share a timestamp', () => {
  let db: Database.Database;
  let tenant: SeededTenant;

  beforeEach(() => {
    db = buildTestDb();
    tenant = seedTenant(db, 'a');
  });

  afterEach(() => {
    db.close();
  });

  const insertExecution = (id: string, traceId = ''): void => {
    db.prepare('INSERT INTO executions (id, timestamp, trace_id) VALUES (?, ?, ?)').run(id, AT, traceId);
  };

  it('takes the organization created last as the latest', () => {
    for (const id of ['tie-z', 'tie-a']) {
      db.prepare('INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, id, id, AT, AT);
    }
    expect(new OrgRepo(db).findLatest()?.id).toBe('tie-a');
  });

  it('lists users oldest first, keeping insertion order within a millisecond, so the first admin is stable', () => {
    for (const id of ['tie-user-z', 'tie-user-a']) {
      db.prepare('INSERT INTO users (id, email, name, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, `${id}@example.test`, id, 'admin', PAST, PAST);
    }
    const ids = new UserRepo(db).list().map((user) => user.id).filter((id) => id.startsWith('tie-user-'));
    expect(ids).toEqual(['tie-user-z', 'tie-user-a']);
  });

  it('lists a user\'s organizations in the order they joined, whatever order the rows were written in', () => {
    db.prepare('INSERT INTO users (id, email, name, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('joiner', 'joiner@example.test', 'joiner', 'admin', PAST, PAST);
    for (const [id, joinedAt] of [['org-late', AT], ['org-early', PAST]] as const) {
      db.prepare('INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, id, id, PAST, PAST);
      db.prepare('INSERT INTO org_members (org_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)').run(id, 'joiner', 'admin', joinedAt);
    }
    expect(new MembershipRepo(db).findOrgsForUser('joiner')).toEqual(['org-early', 'org-late']);
  });

  it('lists the decisions about a subject in the order they were recorded, newest first', () => {
    const insert = db.prepare(`INSERT INTO decision_records (id, organization_id, actor_kind, actor_id, action, subject_kind, subject_id, reason, created_at)
      VALUES (?, ?, 'platform', 'auto-release', ?, 'mutation-proposal', 'proposal-1', 'tie', ?)`);
    for (const [id, action] of [['dec-a', 'approved'], ['dec-b', 'canary'], ['dec-c', 'approved']] as const) {
      insert.run(id, tenant.orgId, action, AT);
    }
    const store = new DecisionStore(db);
    const listed = store.list(tenant.orgId, { subjectKind: 'mutation-proposal', subjectId: 'proposal-1', limit: 10 });
    expect(listed.map((decision) => decision.id)).toEqual(['dec-c', 'dec-b', 'dec-a']);
    // A caller taking the first decision of a kind as the latest gets the one recorded last.
    expect(listed.find((decision) => decision.action === 'approved')?.id).toBe('dec-c');
    expect(store.list(tenant.orgId, { limit: 1 }).map((decision) => decision.id)).toEqual(['dec-c']);
  });

  it('finds the replay of a run recorded last, and lists replays newest first', () => {
    insertExecution('original');
    insertExecution('replay-1', 'run-1');
    insertExecution('replay-2', 'run-1');
    const insert = db.prepare(`INSERT INTO execution_replays (id, original_execution_id, replay_execution_id, outcome, inputs_match, manifest_match, model_match, environment_match, created_at)
      VALUES (?, 'original', ?, 'completed', 1, 1, 1, 1, ?)`);
    insert.run('replay-z', 'replay-1', AT);
    insert.run('replay-a', 'replay-2', AT);
    const executions = new ExecutionRepo(db);
    expect(executions.findReplayOfRun('original', 'run-1')?.id).toBe('replay-a');
    expect(executions.findReplaysByOriginal('original').map((replay) => replay.id)).toEqual(['replay-a', 'replay-z']);
  });

  it('rolls a canary back to the active peer released last', () => {
    const insert = db.prepare(`INSERT INTO releases (id, capability_id, capability_version, manifest, environment, status, created_at)
      VALUES (?, ?, ?, '{}', 'prod', ?, ?)`);
    insert.run('release-z', tenant.capabilityId, 1, 'active', AT);
    insert.run('release-a', tenant.capabilityId, 2, 'active', AT);
    insert.run('canary', tenant.capabilityId, 3, 'canary', AT);
    const releases = new ReleaseRepo(db);
    const canary = releases.findByIdInOrg('canary', tenant.orgId);
    if (!canary) throw new Error('the canary release was not stored');
    expect(releases.findActivePeerInOrg(canary, tenant.orgId)?.id).toBe('release-a');
  });

  it('attaches an execution to the trace run started last', () => {
    insertExecution('execution-1');
    const insert = db.prepare(`INSERT INTO trace_runs (id, organization_id, execution_id, name, start_time) VALUES (?, ?, 'execution-1', 'run', ?)`);
    insert.run('trace-z', tenant.orgId, AT);
    insert.run('trace-a', tenant.orgId, AT);
    expect(new TraceRepo(db).findByExecutionInOrg('execution-1', tenant.orgId)?.id).toBe('trace-a');
  });

  describe('job claims', () => {
    /** Inserts a job of the tenant's workspace created at {@link AT}, in `state`; running jobs hold an expired lease. */
    const insertJob = (id: string, state: 'queued' | 'running'): void => {
      db.prepare(`INSERT INTO execution_jobs (id, organization_id, kind, workspace_id, agent_hash, input_hash, input_json, idempotency_key, state, attempts, available_at, lease_owner, lease_expires_at, created_at)
        VALUES (?, ?, 'agent-specification', ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?)`).run(
        id, tenant.orgId, tenant.workspaceId, 'a'.repeat(64), 'i'.repeat(64), id, state,
        state === 'running' ? 1 : 0, PAST, state === 'running' ? 'dead-worker' : null, state === 'running' ? PAST : null, AT,
      );
    };

    const claimAll = (repo: ExecutionJobRepo): string[] => {
      const claimed: string[] = [];
      for (let job = repo.claimNext('worker', 60_000); job; job = repo.claimNext('worker', 60_000)) claimed.push(job.id);
      return claimed;
    };

    it('claims queued jobs that share a creation time in the order they were enqueued', () => {
      for (const id of ['job-z', 'job-m', 'job-a']) insertJob(id, 'queued');
      expect(claimAll(new ExecutionJobRepo(db))).toEqual(['job-z', 'job-m', 'job-a']);
    });

    it('claims jobs whose lease expired that share a creation time in the order they were enqueued', () => {
      for (const id of ['job-z', 'job-m', 'job-a']) insertJob(id, 'running');
      expect(claimAll(new ExecutionJobRepo(db))).toEqual(['job-z', 'job-m', 'job-a']);
    });

    it('takes over an expired lease before a queued job created in the same millisecond but enqueued after it', () => {
      insertJob('job-expired', 'running');
      insertJob('job-queued', 'queued');
      expect(claimAll(new ExecutionJobRepo(db))).toEqual(['job-expired', 'job-queued']);
    });

    it('starts a queued job created in the same millisecond but enqueued before an expired lease first', () => {
      insertJob('job-queued', 'queued');
      insertJob('job-expired', 'running');
      expect(claimAll(new ExecutionJobRepo(db))).toEqual(['job-queued', 'job-expired']);
    });
  });
});
