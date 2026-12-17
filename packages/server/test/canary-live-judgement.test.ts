import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { AutonomyGovernor } from '../src/application/autonomy-governor.js';
import { CanaryRollbackService } from '../src/application/canary-rollback-service.js';
import { CanaryRotationService } from '../src/application/canary-rotation-service.js';
import { AuditChain } from '../src/audit/chain.js';
import { CanaryLiveScoreRepo, type LiveArm, type LiveOutcome } from '../src/repos/canary-live-score.js';
import { DecisionStore } from '../src/repos/decisions.js';
import { EvalRepo } from '../src/repos/eval.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { CANARY_ROLLED_BACK_ACTION, CanaryRollbackMonitor } from '../src/scheduler/canary-rollback-monitor.js';
import { seedCapability, seedEvalRun, seedRelease } from './application/release-fixtures.js';
import { buildTestDb } from './helpers/db.js';

const ORG = 'org-1';
const CAP = 'cap-1';
const NOW = Date.parse('2026-12-17T12:00:00Z');
/** An ISO time `seconds` before {@link NOW}. */
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();

/**
 * The canary monitor's live-traffic rule, end to end over the database: the
 * scores of sampled live runs (as `CanaryLiveScoring` records them, here
 * written directly with deterministic outcomes, so no model is needed) feed
 * the comparison, and the comparison feeds rollback and rotation.
 */
describe('canary judged on live traffic', () => {
  let db: Database.Database;
  let releases: ReleaseRepo;
  let scores: CanaryLiveScoreRepo;
  let governor: AutonomyGovernor;
  let store: DecisionStore;
  let datasetId: string;
  let stableId: string;
  let canaryId: string;
  const logger = { info: vi.fn(), error: vi.fn() };

  beforeEach(() => {
    db = buildTestDb();
    releases = new ReleaseRepo(db);
    scores = new CanaryLiveScoreRepo(db);
    store = new DecisionStore(db);
    governor = new AutonomyGovernor({ store, audit: new AuditChain(db, false) });
    datasetId = seedCapability(db, ORG, CAP).datasetId;
    stableId = seedRelease(db, CAP, 1, 'active').id;
    canaryId = seedRelease(db, CAP, 2, 'canary').id;
  });
  afterEach(() => db.close());

  const service = () => new CanaryRollbackService(releases, new EvalRepo(db), new AuditChain(db, false), undefined, undefined, () => NOW, scores);

  /** Records `count` scored live runs of one arm, `secondsAgo` before {@link NOW}. */
  function live(arm: LiveArm, outcome: LiveOutcome, count: number, secondsAgo = 60): void {
    for (let index = 0; index < count; index++) {
      scores.record({
        organizationId: ORG, canaryReleaseId: canaryId, releaseId: arm === 'canary' ? canaryId : stableId, arm,
        executionJobId: crypto.randomUUID(), scorer: 'deterministic', outcome, reason: '', costUsd: 0, scoredAt: ago(secondsAgo),
      });
    }
  }

  it('rolls back a canary whose live runs regressed from its stable release\'s in its segment, before any evaluation of it finished', () => {
    live('stable', 'pass', 20);
    live('canary', 'fail', 6);

    const assessment = service().assess(canaryId, ORG, 'system:canary-monitor');

    expect(assessment).toMatchObject({
      action: 'rolled_back',
      targetReleaseId: stableId,
      reason: expect.stringMatching(/^canary regressed from its stable release on live traffic: live traffic: sequential test regressed/),
      live: { canaryReleaseId: canaryId, decision: 'regressed', sampleRate: 0.05, windowSeconds: null, canary: { scored: 6, passed: 0 }, stable: { scored: 20, passed: 20 } },
    });
    expect(assessment.evaluationId).toBeUndefined();
    expect(releases.findByIdInOrg(canaryId, ORG)?.status).toBe('rolled_back');
  });

  it('leaves a canary alone while its live runs keep up with the stable release\'s, and reports the comparison', () => {
    seedEvalRun(db, { id: 'eval-1', releaseId: canaryId, datasetId, status: 'passed', score: 0.95, startedAt: ago(600), finishedAt: ago(500) });
    live('stable', 'pass', 20);
    live('canary', 'pass', 40);

    expect(service().assess(canaryId, ORG, 'tester')).toMatchObject({ action: 'no_action', evaluationId: 'eval-1', live: { decision: 'healthy' } });
    expect(releases.findByIdInOrg(canaryId, ORG)?.status).toBe('canary');
  });

  it('still reports a failing evaluation first, and needs enough stable runs before live traffic decides anything', () => {
    live('stable', 'pass', 9);
    live('canary', 'fail', 30);
    expect(service().inspect(canaryId, ORG)).toEqual({ status: 'unknown', reason: 'no evaluation result is available' });

    seedEvalRun(db, { id: 'eval-bad', releaseId: canaryId, datasetId, status: 'failed', score: 0.1, startedAt: ago(600), finishedAt: ago(500) });
    live('stable', 'pass', 11);
    expect(service().inspect(canaryId, ORG)).toMatchObject({ status: 'failing' });
  });

  it('reads only the live runs scored within the canary\'s window', () => {
    releases.updateCanaryRuleInOrg(canaryId, ORG, { percent: 10, windowSeconds: 600, segmentExpr: null, liveSampleRate: 0.2 });
    live('stable', 'pass', 20, 300);
    live('canary', 'fail', 6, 3_600);

    const comparison = service().liveComparison(canaryId, ORG);
    expect(comparison).toMatchObject({ sampleRate: 0.2, windowSeconds: 600, decision: 'insufficient-baseline', canary: { scored: 0 }, stable: { scored: 20 } });
    expect(service().assess(canaryId, ORG, 'tester').action).toBe('no_action');
  });

  it('judges canaries on evaluations alone when live scores are not read', () => {
    live('stable', 'pass', 20);
    live('canary', 'fail', 6);
    const withoutLive = new CanaryRollbackService(releases, new EvalRepo(db), new AuditChain(db, false), undefined, undefined, () => NOW);
    expect(withoutLive.liveComparison(canaryId, ORG)).toBeNull();
    expect(withoutLive.assess(canaryId, ORG, 'tester')).toEqual({ action: 'no_action', reason: 'no evaluation result is available', releaseId: canaryId });
  });

  it('never gates a live-traffic rollback: the monitor rolls back with the autonomy cap spent and the kill switch on, and the rollback counts toward the cap', async () => {
    live('stable', 'pass', 20);
    live('canary', 'fail', 6);
    governor.configure(ORG, 'admin-1', { level: 'observe', maxActionsPerDay: 1, maxSpendUsdPerDay: 1 });
    governor.recordPlatform(ORG, { actorId: 'observer', action: 'observer.mined', subjectKind: 'capability', subjectId: CAP, reason: 'spends the day\'s only action', evidence: {} });
    governor.setHalted(ORG, 'admin-1', true, 'stop everything');
    expect(governor.permit(ORG, 'observe').ok).toBe(false);
    const before = governor.usage(ORG).actions;

    await new CanaryRollbackMonitor(releases, service(), logger, governor).poll();

    expect(releases.findByIdInOrg(canaryId, ORG)?.status).toBe('rolled_back');
    expect(governor.usage(ORG).actions).toBe(before + 1);
    expect(store.list(ORG, { subjectKind: 'release', subjectId: canaryId, limit: 5 })).toEqual([expect.objectContaining({
      action: CANARY_ROLLED_BACK_ACTION,
      evidence: expect.objectContaining({ live: expect.objectContaining({ decision: 'regressed' }), outcome: { status: 'rolled-back', restoredReleaseId: stableId } }),
    })]);
  });

  it('holds the rotation of a canary whose live runs regressed, leaving the rollback to the monitor', () => {
    seedEvalRun(db, { id: 'eval-1', releaseId: canaryId, datasetId, status: 'passed', score: 0.95, startedAt: ago(600), finishedAt: ago(500) });
    live('stable', 'pass', 20);
    live('canary', 'fail', 6);
    const decisions = { recordPlatform: vi.fn(), permitCanaryRotation: () => ({ ok: true as const, level: 'auto-promote' as const }) };
    const rotation = new CanaryRotationService(releases, new EvalRepo(db), { transition: vi.fn() }, { append: vi.fn() }, decisions, (work) => db.transaction(work)(), () => NOW, service());

    expect(rotation.rotate(canaryId, ORG, 'sched-1')).toEqual({
      action: 'skipped',
      reason: expect.stringMatching(/^live traffic: sequential test regressed .*; rollback is left to the canary monitor$/),
    });
    expect(releases.findByIdInOrg(canaryId, ORG)?.canaryPercent).toBe(10);
    expect(decisions.recordPlatform).not.toHaveBeenCalled();
  });
});
