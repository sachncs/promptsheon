import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { AutonomyGovernor } from '../src/application/autonomy-governor.js';
import { CanaryRollbackService } from '../src/application/canary-rollback-service.js';
import { AuditChain } from '../src/audit/chain.js';
import { DecisionStore } from '../src/repos/decisions.js';
import { EvalRepo } from '../src/repos/eval.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { CANARY_MONITOR_ACTOR, CANARY_ROLLED_BACK_ACTION, CanaryRollbackMonitor } from '../src/scheduler/canary-rollback-monitor.js';
import { seedCapability, seedEvalRun, seedRelease } from './application/release-fixtures.js';
import { buildTestDb } from './helpers/db.js';

const ORG = 'org-1';
const CAP = 'cap-1';

describe('CanaryRollbackMonitor', () => {
  let db: Database.Database;
  let releases: ReleaseRepo;
  let store: DecisionStore;
  let governor: AutonomyGovernor;
  let datasetId: string;
  const logger = { info: vi.fn(), error: vi.fn() };

  beforeEach(() => {
    db = buildTestDb();
    releases = new ReleaseRepo(db);
    store = new DecisionStore(db);
    governor = new AutonomyGovernor({ store, audit: new AuditChain(db, false) });
    datasetId = seedCapability(db, ORG, CAP).datasetId;
  });
  afterEach(() => db.close());

  function monitor(rollback: CanaryRollbackService = new CanaryRollbackService(releases, new EvalRepo(db), new AuditChain(db, false))): CanaryRollbackMonitor {
    return new CanaryRollbackMonitor(releases, rollback, logger, governor);
  }

  it('records each rollback it makes as a settled platform decision with its evidence', async () => {
    const stable = seedRelease(releases, CAP, 1, 'active');
    const canary = seedRelease(releases, CAP, 2, 'canary');
    seedEvalRun(db, { id: 'eval-1', releaseId: canary.id, datasetId, status: 'failed', score: 0.2, startedAt: '2026-02-01T00:00:00Z' });

    await monitor().poll();

    expect(releases.findById(canary.id)?.status).toBe('rolled_back');
    expect(store.list(ORG, { subjectKind: 'release', subjectId: canary.id, limit: 5 })).toEqual([expect.objectContaining({
      actorKind: 'platform',
      actorId: CANARY_MONITOR_ACTOR,
      action: CANARY_ROLLED_BACK_ACTION,
      reason: 'evaluation quality regression exceeded the configured floor',
      evidence: { evaluationId: 'eval-1', outcome: { status: 'rolled-back', restoredReleaseId: stable.id } },
    })]);
  });

  it('logs an error and records a failed decision when a regressed canary cannot be rolled back', async () => {
    seedRelease(releases, CAP, 1, 'active');
    const canary = seedRelease(releases, CAP, 2, 'canary');
    seedEvalRun(db, { id: 'eval-1', releaseId: canary.id, datasetId, status: 'failed', score: 0.2, startedAt: '2026-02-01T00:00:00Z' });
    const refusing = new CanaryRollbackService(
      Object.assign(Object.create(releases) as ReleaseRepo, { rollbackAtomicallyInOrg: () => false }),
      new EvalRepo(db),
      new AuditChain(db, false),
    );

    await monitor(refusing).poll();

    expect(releases.findById(canary.id)?.status).toBe('canary');
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ releaseId: canary.id, action: 'rollback_failed' }), 'canary release regressed but its rollback failed');
    expect(store.list(ORG, { subjectKind: 'release', subjectId: canary.id, limit: 5 })).toEqual([expect.objectContaining({
      action: CANARY_ROLLED_BACK_ACTION,
      evidence: { evaluationId: 'eval-1', outcome: { status: 'failed', error: 'rollback transaction failed' } },
    })]);
  });

  it('counts each rollback toward the daily cap, yet rolls back even when the cap is spent', async () => {
    seedRelease(releases, CAP, 1, 'active');
    const canary = seedRelease(releases, CAP, 2, 'canary');
    seedEvalRun(db, { id: 'eval-1', releaseId: canary.id, datasetId, status: 'failed', score: 0.2, startedAt: '2026-02-01T00:00:00Z' });
    governor.configure(ORG, 'admin-1', { level: 'observe', maxActionsPerDay: 1, maxSpendUsdPerDay: 1 });
    governor.recordPlatform(ORG, { actorId: 'observer', action: 'observer.mined', subjectKind: 'capability', subjectId: CAP, reason: 'spends the day\'s only action', evidence: {} });
    expect(governor.permit(ORG, 'observe').ok).toBe(false);
    const before = governor.usage(ORG).actions;

    await monitor().poll();

    expect(releases.findById(canary.id)?.status).toBe('rolled_back');
    expect(governor.usage(ORG).actions).toBe(before + 1);
  });

  it('records nothing for a canary it leaves alone', async () => {
    seedRelease(releases, CAP, 1, 'active');
    const canary = seedRelease(releases, CAP, 2, 'canary');
    seedEvalRun(db, { id: 'eval-1', releaseId: canary.id, datasetId, status: 'passed', score: 0.95, startedAt: '2026-02-01T00:00:00Z' });

    await monitor().poll();

    expect(releases.findById(canary.id)?.status).toBe('canary');
    expect(store.list(ORG, { limit: 5 })).toEqual([]);
  });

  it('keeps assessing the remaining releases when one assessment throws', async () => {
    const listed = { listCanaryReleases: () => [
      { releaseId: 'bad', organizationId: ORG },
      { releaseId: 'good', organizationId: ORG },
    ] } as unknown as ReleaseRepo;
    const assess = vi.fn((releaseId: string) => {
      if (releaseId === 'bad') throw new Error('boom');
      return { action: 'rolled_back', releaseId, reason: 'regressed' };
    });
    const sweeping = new CanaryRollbackMonitor(listed, { assess } as unknown as CanaryRollbackService, logger, governor);

    await sweeping.poll();

    expect(assess).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ releaseId: 'bad' }), 'canary assessment failed');
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ releaseId: 'good' }), 'canary release automatically rolled back');
    expect(store.list(ORG, { subjectKind: 'release', subjectId: 'good', limit: 5 })).toHaveLength(1);
  });
});
