import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, type MigrationSql } from '@promptsheon/shared';
import { ExecutionCheckpointRepo } from '../src/repos/execution-checkpoint.js';
import { ExecutionJobRepo, ExecutionLeaseLostError } from '../src/repos/execution-job.js';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'shared', 'db', 'migrations');
const migrations: MigrationSql[] = readdirSync(migrationsDir)
  .filter((file) => file.endsWith('.up.sql'))
  .map((file) => ({ version: Number.parseInt(file.split('_')[0] ?? '0', 10), name: file, up: readFileSync(join(migrationsDir, file), 'utf8') }))
  .sort((left, right) => left.version - right.version);

describe('ExecutionCheckpointRepo', () => {
  let db: Database.Database;
  let repo: ExecutionCheckpointRepo;
  let executionId: string;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyMigrations(db, migrations);
    db.prepare("INSERT INTO orgs (id, name, slug, created_at, updated_at) VALUES ('org1', 'One', 'one', '2026-01-01', '2026-01-01')").run();
    db.prepare("INSERT INTO workspaces (id, name, organization, org_id, created_at, updated_at) VALUES ('ws1', 'Workspace', '', 'org1', '2026-01-01', '2026-01-01')").run();
    executionId = new ExecutionJobRepo(db).enqueue({ organizationId: 'org1', workspaceId: 'ws1', agentHash: 'a'.repeat(64), inputHash: 'i'.repeat(64), inputJson: '{}', idempotencyKey: 'checkpoint' }).id;
    repo = new ExecutionCheckpointRepo(db);
  });

  it('upserts steps and lists them in deterministic order', () => {
    repo.save({ executionId, stepId: 'b', state: 'completed', output: 'two', metadata: { index: 2 } });
    repo.save({ executionId, stepId: 'a', state: 'completed', output: 'one', metadata: { index: 1 } });
    repo.save({ executionId, stepId: 'b', state: 'completed', output: 'updated', metadata: { index: 3 } });
    expect(repo.list(executionId).map((checkpoint) => [checkpoint.stepId, checkpoint.output])).toEqual([['a', 'one'], ['b', 'updated']]);
    expect(repo.clear(executionId)).toBe(2);
    expect(repo.list(executionId)).toEqual([]);
  });

  it('fences every write of an attempt whose lease another claim superseded', () => {
    const jobs = new ExecutionJobRepo(db);
    const first = jobs.claimNext('worker-1', 1)!;
    const stale = { owner: 'worker-1', attempt: first.attempts };
    repo.save({ executionId, stepId: 'a', state: 'completed', output: 'first attempt', metadata: {} }, stale);

    // The lease expires and the same worker reclaims the job: only the attempt number tells them apart.
    db.prepare("UPDATE execution_jobs SET lease_expires_at = '2020-01-01T00:00:00.000Z'").run();
    const second = jobs.claimNext('worker-1', 60_000)!;
    expect(second.attempts).toBe(first.attempts + 1);
    const live = { owner: 'worker-1', attempt: second.attempts };
    repo.save({ executionId, stepId: 'a', state: 'completed', output: 'second attempt', metadata: {} }, live);

    expect(() => repo.save({ executionId, stepId: 'a', state: 'failed', output: 'zombie', metadata: {} }, stale)).toThrow(ExecutionLeaseLostError);
    expect(() => jobs.transition('org1', executionId, 'running', 'completed', { resultJson: '{}', lease: stale })).toThrow(ExecutionLeaseLostError);
    expect(() => jobs.transition('org1', executionId, 'running', 'queued', { lease: stale })).toThrow(ExecutionLeaseLostError);
    expect(() => jobs.releaseClaim('org1', executionId, stale, new Date().toISOString())).toThrow(ExecutionLeaseLostError);
    expect(jobs.renewLease('org1', executionId, stale, 60_000)).toBe(false);
    expect(repo.list(executionId).map((checkpoint) => checkpoint.output)).toEqual(['second attempt']);
    expect(jobs.get('org1', executionId).state).toBe('running');

    expect(jobs.renewLease('org1', executionId, live, 60_000)).toBe(true);
    expect(jobs.transition('org1', executionId, 'running', 'completed', { resultJson: '{}', lease: live }).state).toBe('completed');
    // Once the job is no longer running, no attempt may write to its journal.
    expect(() => repo.save({ executionId, stepId: 'b', state: 'completed', output: 'late', metadata: {} }, live)).toThrow(ExecutionLeaseLostError);
  });
});
