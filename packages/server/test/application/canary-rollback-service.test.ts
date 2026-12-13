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
    const stable = seedRelease(db, 'cap-1', 1, 'active');
    const canary = seedRelease(db, 'cap-1', 2, 'canary');
    run(canary.id, 'eval-1', 'failed', 0.2, '2026-02-01T00:00:00Z');

    const result = service.assess(canary.id, 'org-1', 'system:canary-monitor');

    expect(result).toMatchObject({ action: 'rolled_back', targetReleaseId: stable.id, evaluationId: 'eval-1' });
    expect(releases.findByIdInOrg(canary.id, 'org-1')).toMatchObject({ status: 'rolled_back', canaryPercent: 0 });
    expect(releases.findByIdInOrg(stable.id, 'org-1')?.status).toBe('active');
    const rows = releases.listTransitions(canary.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ fromStatus: 'canary', toStatus: 'rolled_back', actorId: 'api' });
    expect(rows[0]?.reason).toContain('system:canary-monitor');
    expect(releases.listTransitions(stable.id)).toHaveLength(0);
  });

  it('cuts a regressed canary even when no active peer exists', () => {
    const canary = seedRelease(db, 'cap-1', 1, 'canary');
    run(canary.id, 'eval-1', 'failed', 0.1, '2026-02-01T00:00:00Z');

    const result = service.assess(canary.id, 'org-1', 'system:canary-monitor');

    expect(result.action).toBe('rolled_back');
    expect(result.targetReleaseId).toBeUndefined();
    expect(releases.findByIdInOrg(canary.id, 'org-1')).toMatchObject({ status: 'rolled_back', canaryPercent: 0 });
    expect(releases.listTransitions(canary.id).map((t) => t.toStatus)).toEqual(['rolled_back']);
  });

  it('never rolls back the only active release', () => {
    const only = seedRelease(db, 'cap-1', 1, 'active');
    run(only.id, 'eval-1', 'failed', 0.1, '2026-02-01T00:00:00Z');

    expect(service.assess(only.id, 'org-1', 'system').action).toBe('no_action');
    expect(releases.findByIdInOrg(only.id, 'org-1')?.status).toBe('active');
  });

  it('treats a newest running evaluation as neither pass nor fail', () => {
    seedRelease(db, 'cap-1', 1, 'active');
    const canary = seedRelease(db, 'cap-1', 2, 'canary');
    run(canary.id, 'eval-old', 'passed', 0.95, '2026-02-01T00:00:00Z');
    run(canary.id, 'eval-new', 'running', 0, '2026-02-02T00:00:00Z');

    expect(service.assess(canary.id, 'org-1', 'system')).toMatchObject({ action: 'no_action', reason: 'evaluation is healthy', evaluationId: 'eval-old' });
    expect(releases.findByIdInOrg(canary.id, 'org-1')?.status).toBe('canary');
  });

  it('only waits when every run is still running', () => {
    const canary = seedRelease(db, 'cap-1', 1, 'canary');
    run(canary.id, 'eval-1', 'running', 0, '2026-02-01T00:00:00Z');

    expect(service.assess(canary.id, 'org-1', 'system')).toMatchObject({ action: 'no_action', reason: 'evaluation is still running' });
  });

  it('rolls back when the newest completed run failed after an older pass', () => {
    seedRelease(db, 'cap-1', 1, 'active');
    const canary = seedRelease(db, 'cap-1', 2, 'canary');
    run(canary.id, 'eval-old', 'passed', 0.95, '2026-02-01T00:00:00Z');
    run(canary.id, 'eval-new', 'failed', 0.3, '2026-02-02T00:00:00Z');

    expect(service.assess(canary.id, 'org-1', 'system').action).toBe('rolled_back');
  });

  describe('against the active release it would replace', () => {
    const CASES = 40;
    /** A finished run on the dataset whose cases at `failing` seqs failed. */
    const graded = (releaseId: string, id: string, failing: ReadonlySet<number>, startedAt = '2026-02-01T00:00:00Z') => {
      const passed = CASES - failing.size;
      run(releaseId, id, 'passed', passed / CASES, startedAt);
      const evals = new EvalRepo(db);
      for (let seq = 0; seq < CASES; seq++) {
        evals.addResult({ runId: id, caseId: null, seq, passed: !failing.has(seq), actual: '', error: '', latencyMs: 1 });
      }
    };
    const seqs = (...values: number[]) => new Set(values);

    it('rolls back a canary above the floor whose cases regressed, with the tests as evidence', () => {
      const stable = seedRelease(db, 'cap-1', 1, 'active');
      const canary = seedRelease(db, 'cap-1', 2, 'canary');
      graded(stable.id, 'eval-stable', seqs(39));
      // 75% clears the 0.7 floor, but the active release passed 39 of 40.
      graded(canary.id, 'eval-canary', seqs(0, 4, 8, 12, 16, 20, 24, 28, 32, 36));

      const result = service.assess(canary.id, 'org-1', 'system:canary-monitor');

      expect(result).toMatchObject({ action: 'rolled_back', targetReleaseId: stable.id, evaluationId: 'eval-canary' });
      expect(result.reason).toContain('canary regressed from the active release');
      expect(result.comparison).toMatchObject({ baselineReleaseId: stable.id, sequential: { decision: 'regressed' } });
      expect(result.comparison?.baselinePassRate).toBeCloseTo(40 / 42, 10);
      expect(releases.findByIdInOrg(canary.id, 'org-1')?.status).toBe('rolled_back');
      expect(releases.findByIdInOrg(stable.id, 'org-1')?.status).toBe('active');
      const audit = db.prepare("SELECT details FROM audit_entries WHERE action = 'release.auto_rollback'").get() as { details: string };
      expect(JSON.parse(audit.details)).toMatchObject({ comparison: { sequential: { decision: 'regressed' } } });
    });

    it('keeps a canary that is as good as the active release', () => {
      const stable = seedRelease(db, 'cap-1', 1, 'active');
      const canary = seedRelease(db, 'cap-1', 2, 'canary');
      graded(stable.id, 'eval-stable', seqs(39));
      graded(canary.id, 'eval-canary', seqs(17));

      const result = service.assess(canary.id, 'org-1', 'system');

      expect(result).toMatchObject({ action: 'no_action', reason: 'evaluation is healthy and no worse than the active release', comparison: { sequential: { decision: 'healthy' } } });
      expect(releases.findByIdInOrg(canary.id, 'org-1')?.status).toBe('canary');
    });

    it('waits for more cases when they cannot yet tell the canary from the active release', () => {
      const stable = seedRelease(db, 'cap-1', 1, 'active');
      const canary = seedRelease(db, 'cap-1', 2, 'canary');
      graded(stable.id, 'eval-stable', seqs(39));
      graded(canary.id, 'eval-canary', seqs(5, 15, 25, 35));

      expect(service.assess(canary.id, 'org-1', 'system')).toMatchObject({ action: 'no_action', comparison: { sequential: { decision: 'continue' } } });
      expect(releases.findByIdInOrg(canary.id, 'org-1')?.status).toBe('canary');
    });

    it('compares only the newest finished run of each release', () => {
      const stable = seedRelease(db, 'cap-1', 1, 'active');
      const canary = seedRelease(db, 'cap-1', 2, 'canary');
      graded(stable.id, 'eval-stable', seqs(39));
      graded(canary.id, 'eval-canary-old', seqs(0, 4, 8, 12, 16, 20, 24, 28, 32, 36), '2026-02-01T00:00:00Z');
      graded(canary.id, 'eval-canary-new', seqs(17), '2026-02-02T00:00:00Z');

      expect(service.assess(canary.id, 'org-1', 'system')).toMatchObject({ action: 'no_action', evaluationId: 'eval-canary-new' });
    });

    it('leaves the floor as the only rule when the active release has no graded cases', () => {
      seedRelease(db, 'cap-1', 1, 'active');
      const canary = seedRelease(db, 'cap-1', 2, 'canary');
      graded(canary.id, 'eval-canary', seqs(0, 4, 8, 12, 16, 20, 24, 28, 32, 36));

      const result = service.assess(canary.id, 'org-1', 'system');
      expect(result).toMatchObject({ action: 'no_action', reason: 'evaluation is healthy' });
      expect(result.comparison).toBeUndefined();
    });
  });

  it('does not touch a release owned by another organization', () => {
    seedCapability(db, 'org-2', 'cap-2');
    const foreign = seedRelease(db, 'cap-2', 1, 'canary');

    expect(service.assess(foreign.id, 'org-1', 'system')).toMatchObject({ action: 'no_action', reason: 'release not found' });
    expect(releases.findByIdInOrg(foreign.id, 'org-2')?.status).toBe('canary');
  });

  it('reports a rollback that throws as rollback_failed instead of throwing', () => {
    seedRelease(db, 'cap-1', 1, 'active');
    const canary = seedRelease(db, 'cap-1', 2, 'canary');
    run(canary.id, 'eval-1', 'failed', 0.2, '2026-02-01T00:00:00Z');
    const failing = new CanaryRollbackService(
      Object.assign(Object.create(releases) as ReleaseRepo, {
        rollbackAtomicallyInOrg: () => { throw new Error('release changed before rollback'); },
      }),
      new EvalRepo(db),
      new AuditChain(db),
    );

    const result = failing.assess(canary.id, 'org-1', 'system');

    expect(result.action).toBe('rollback_failed');
    expect(result.reason).toContain('release changed before rollback');
    expect(releases.findByIdInOrg(canary.id, 'org-1')?.status).toBe('canary');
  });

  it('reports a rollback whose transaction does not commit as rollback_failed, not as a healthy canary', () => {
    seedRelease(db, 'cap-1', 1, 'active');
    const canary = seedRelease(db, 'cap-1', 2, 'canary');
    run(canary.id, 'eval-1', 'failed', 0.2, '2026-02-01T00:00:00Z');
    const refusing = new CanaryRollbackService(
      Object.assign(Object.create(releases) as ReleaseRepo, { rollbackAtomicallyInOrg: () => false }),
      new EvalRepo(db),
      new AuditChain(db),
    );

    expect(refusing.assess(canary.id, 'org-1', 'system')).toMatchObject({ action: 'rollback_failed', reason: 'rollback transaction failed', evaluationId: 'eval-1' });
    expect(releases.findByIdInOrg(canary.id, 'org-1')?.status).toBe('canary');
  });
});
