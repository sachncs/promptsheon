import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { CanaryRollbackService } from '../../src/application/canary-rollback-service.js';
import { ReleaseRepo } from '../../src/repos/release.js';
import { EvalRepo } from '../../src/repos/eval.js';
import { AuditChain } from '../../src/audit/chain.js';
import { buildTestDb } from '../helpers/db.js';
import { seedCapability, seedEvalRun, seedRelease } from './release-fixtures.js';

describe('CanaryRollbackService against a real database', () => {
  let db: Database.Database;
  let releases: ReleaseRepo;
  let service: CanaryRollbackService;
  let datasetId: string;

  beforeEach(() => {
    db = buildTestDb();
    releases = new ReleaseRepo(db);
    service = new CanaryRollbackService(releases, new EvalRepo(db), new AuditChain(db));
    datasetId = seedCapability(db, 'org-1', 'cap-1').datasetId;
  });
  afterEach(() => db.close());

  const run = (releaseId: string, id: string, status: 'running' | 'passed' | 'failed' | 'error', score: number, startedAt: string) =>
    seedEvalRun(db, { id, releaseId, datasetId, status, score, startedAt });

  it('rolls a regressed canary back, reactivates the peer and records both transitions', () => {
    const stable = seedRelease(releases, 'cap-1', 1, 'active');
    const canary = seedRelease(releases, 'cap-1', 2, 'canary');
    run(canary.id, 'eval-1', 'failed', 0.2, '2026-02-01T00:00:00Z');

    const result = service.assess(canary.id, 'org-1', 'system:canary-monitor');

    expect(result).toMatchObject({ action: 'rolled_back', targetReleaseId: stable.id, evaluationId: 'eval-1' });
    expect(releases.findById(canary.id)).toMatchObject({ status: 'rolled_back', canaryPercent: 0 });
    expect(releases.findById(stable.id)?.status).toBe('active');
    const rows = releases.listTransitions(canary.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ fromStatus: 'canary', toStatus: 'rolled_back', actorId: 'api' });
    expect(rows[0]?.reason).toContain('system:canary-monitor');
    expect(releases.listTransitions(stable.id)).toHaveLength(0);
  });

  it('cuts a regressed canary even when no active peer exists', () => {
    const canary = seedRelease(releases, 'cap-1', 1, 'canary');
    run(canary.id, 'eval-1', 'failed', 0.1, '2026-02-01T00:00:00Z');

    const result = service.assess(canary.id, 'org-1', 'system:canary-monitor');

    expect(result.action).toBe('rolled_back');
    expect(result.targetReleaseId).toBeUndefined();
    expect(releases.findById(canary.id)).toMatchObject({ status: 'rolled_back', canaryPercent: 0 });
    expect(releases.listTransitions(canary.id).map((t) => t.toStatus)).toEqual(['rolled_back']);
  });

  it('never rolls back the only active release', () => {
    const only = seedRelease(releases, 'cap-1', 1, 'active');
    run(only.id, 'eval-1', 'failed', 0.1, '2026-02-01T00:00:00Z');

    expect(service.assess(only.id, 'org-1', 'system').action).toBe('no_action');
    expect(releases.findById(only.id)?.status).toBe('active');
  });

  it('treats a newest running evaluation as neither pass nor fail', () => {
    seedRelease(releases, 'cap-1', 1, 'active');
    const canary = seedRelease(releases, 'cap-1', 2, 'canary');
    run(canary.id, 'eval-old', 'passed', 0.95, '2026-02-01T00:00:00Z');
    run(canary.id, 'eval-new', 'running', 0, '2026-02-02T00:00:00Z');

    expect(service.assess(canary.id, 'org-1', 'system')).toMatchObject({ action: 'no_action', reason: 'evaluation is healthy', evaluationId: 'eval-old' });
    expect(releases.findById(canary.id)?.status).toBe('canary');
  });

  it('only waits when every run is still running', () => {
    const canary = seedRelease(releases, 'cap-1', 1, 'canary');
    run(canary.id, 'eval-1', 'running', 0, '2026-02-01T00:00:00Z');

    expect(service.assess(canary.id, 'org-1', 'system')).toMatchObject({ action: 'no_action', reason: 'evaluation is still running' });
  });

  it('rolls back when the newest completed run failed after an older pass', () => {
    seedRelease(releases, 'cap-1', 1, 'active');
    const canary = seedRelease(releases, 'cap-1', 2, 'canary');
    run(canary.id, 'eval-old', 'passed', 0.95, '2026-02-01T00:00:00Z');
    run(canary.id, 'eval-new', 'failed', 0.3, '2026-02-02T00:00:00Z');

    expect(service.assess(canary.id, 'org-1', 'system').action).toBe('rolled_back');
  });

  it('does not touch a release owned by another organization', () => {
    seedCapability(db, 'org-2', 'cap-2');
    const foreign = seedRelease(releases, 'cap-2', 1, 'canary');

    expect(service.assess(foreign.id, 'org-1', 'system')).toMatchObject({ action: 'no_action', reason: 'release not found' });
    expect(releases.findById(foreign.id)?.status).toBe('canary');
  });

  it('reports a failing rollback as no_action instead of throwing', () => {
    seedRelease(releases, 'cap-1', 1, 'active');
    const canary = seedRelease(releases, 'cap-1', 2, 'canary');
    run(canary.id, 'eval-1', 'failed', 0.2, '2026-02-01T00:00:00Z');
    const failing = new CanaryRollbackService(
      Object.assign(Object.create(releases) as ReleaseRepo, {
        rollbackAtomicallyInOrg: () => { throw new Error('release changed before rollback'); },
      }),
      new EvalRepo(db),
      new AuditChain(db),
    );

    const result = failing.assess(canary.id, 'org-1', 'system');

    expect(result.action).toBe('no_action');
    expect(result.reason).toContain('release changed before rollback');
    expect(releases.findById(canary.id)?.status).toBe('canary');
  });
});
