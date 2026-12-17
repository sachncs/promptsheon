import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { CanaryRollbackService } from '../src/application/canary-rollback-service.js';
import { CanaryRotationService } from '../src/application/canary-rotation-service.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { EvalRepo } from '../src/repos/eval.js';
import { AuditChain } from '../src/audit/chain.js';
import { computeManifestHashFromJson } from '../src/repos/manifest.js';
import { buildTestDb } from './helpers/db.js';
import { seedCapability, seedEvalRun, seedRelease } from './application/release-fixtures.js';

const ORG = 'org-1';
const NOW = Date.parse('2026-03-01T12:00:00Z');
/** An ISO time `seconds` before {@link NOW}. */
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();

describe('canary rule', () => {
  let db: Database.Database;
  let releases: ReleaseRepo;
  let datasetId: string;

  beforeEach(() => {
    db = buildTestDb();
    releases = new ReleaseRepo(db);
    datasetId = seedCapability(db, ORG, 'cap-1').datasetId;
    seedCapability(db, 'org-2', 'cap-2');
  });
  afterEach(() => db.close());

  /** A finished release-sourced run of `releaseId` that ended `secondsAgo` before {@link NOW}. */
  function finished(releaseId: string, id: string, status: 'passed' | 'failed', score: number, secondsAgo: number): void {
    seedEvalRun(db, { id, releaseId, datasetId, status, score, startedAt: ago(secondsAgo + 60), finishedAt: ago(secondsAgo) });
  }

  function withWindow(releaseId: string, windowSeconds: number | null): void {
    expect(releases.updateCanaryRuleInOrg(releaseId, ORG, { percent: 10, windowSeconds, segmentExpr: null, liveSampleRate: null })).not.toBeNull();
  }

  describe('ReleaseRepo', () => {
    it('stores and reads back the whole rule, and clears what a later rule leaves out', () => {
      const canary = seedRelease(db, 'cap-1', 2, 'canary');
      expect(releases.updateCanaryRuleInOrg(canary.id, ORG, { percent: 40, windowSeconds: 600, segmentExpr: 'user == "a"', liveSampleRate: 0.2 }))
        .toMatchObject({ canaryPercent: 40, canaryWindowSeconds: 600, canarySegmentExpr: 'user == "a"', canaryLiveSampleRate: 0.2 });
      expect(releases.findByIdInOrg(canary.id, ORG)).toMatchObject({ canaryPercent: 40, canaryWindowSeconds: 600, canarySegmentExpr: 'user == "a"', canaryLiveSampleRate: 0.2 });
      releases.updateCanaryRuleInOrg(canary.id, ORG, { percent: 5, windowSeconds: null, segmentExpr: null, liveSampleRate: null });
      expect(releases.findByIdInOrg(canary.id, ORG)).toMatchObject({ canaryPercent: 5, canaryWindowSeconds: null, canarySegmentExpr: null, canaryLiveSampleRate: null });
    });

    it('writes nothing for a release that does not serve traffic or is another organization\'s', () => {
      const draft = seedRelease(db, 'cap-1', 3, 'draft');
      const foreign = seedRelease(db, 'cap-2', 1, 'canary');
      const rule = { percent: 50, windowSeconds: 60, segmentExpr: 'user == "a"', liveSampleRate: null };
      expect(releases.updateCanaryRuleInOrg(draft.id, ORG, rule)).toBeNull();
      expect(releases.updateCanaryRuleInOrg(foreign.id, ORG, rule)).toBeNull();
      expect(releases.findByIdInOrg(foreign.id, 'org-2')).toMatchObject({ canaryPercent: 10, canaryWindowSeconds: null, canarySegmentExpr: null });
    });

    it('finds the canaries of a stable release\'s capability and environment, with their manifest hash and segment', () => {
      const stable = seedRelease(db, 'cap-1', 1, 'active');
      const canary = seedRelease(db, 'cap-1', 2, 'canary');
      seedRelease(db, 'cap-1', 3, 'canary', 'staging');
      seedRelease(db, 'cap-2', 1, 'canary');
      releases.updateCanaryRuleInOrg(canary.id, ORG, { percent: 20, windowSeconds: null, segmentExpr: 'user == "a"', liveSampleRate: null });

      expect(releases.findCanariesOfReleaseInOrg(stable.id, ORG)).toEqual([{
        id: canary.id,
        canaryPercent: 20,
        capabilityVersionId: null,
        segmentExpr: 'user == "a"',
        // A rule that sets no rate samples at the default.
        liveSampleRate: 0.05,
        manifestHash: computeManifestHashFromJson(JSON.stringify({ version: 2 })),
      }]);
      expect(releases.findCanariesOfReleaseInOrg(stable.id, 'org-2')).toEqual([]);
    });
  });

  describe('rollback window', () => {
    const service = () => new CanaryRollbackService(releases, new EvalRepo(db), new AuditChain(db), undefined, undefined, () => NOW);

    it('without a window still rolls back on a failure however old', () => {
      seedRelease(db, 'cap-1', 1, 'active');
      const canary = seedRelease(db, 'cap-1', 2, 'canary');
      finished(canary.id, 'old-fail', 'failed', 0.1, 7 * 86_400);

      expect(service().assess(canary.id, ORG, 'monitor')).toMatchObject({ action: 'rolled_back', evaluationId: 'old-fail' });
    });

    it('ignores a failure that finished before the window and reports that the window holds no evidence', () => {
      seedRelease(db, 'cap-1', 1, 'active');
      const canary = seedRelease(db, 'cap-1', 2, 'canary');
      withWindow(canary.id, 3600);
      finished(canary.id, 'old-fail', 'failed', 0.1, 3601);

      expect(service().assess(canary.id, ORG, 'monitor')).toEqual({
        action: 'no_action',
        reason: 'no evaluation finished within the canary window (the last 3600s)',
        releaseId: canary.id,
      });
      expect(releases.findByIdInOrg(canary.id, ORG)?.status).toBe('canary');
    });

    it('judges on the newest run within the window, not an older failure outside it', () => {
      seedRelease(db, 'cap-1', 1, 'active');
      const canary = seedRelease(db, 'cap-1', 2, 'canary');
      withWindow(canary.id, 3600);
      finished(canary.id, 'old-fail', 'failed', 0.1, 7200);
      finished(canary.id, 'recent-pass', 'passed', 0.9, 60);

      expect(service().assess(canary.id, ORG, 'monitor')).toMatchObject({ action: 'no_action', evaluationId: 'recent-pass' });
    });

    it('rolls back on a failure that finished within the window', () => {
      seedRelease(db, 'cap-1', 1, 'active');
      const canary = seedRelease(db, 'cap-1', 2, 'canary');
      withWindow(canary.id, 3600);
      finished(canary.id, 'recent-fail', 'failed', 0.1, 3599);

      expect(service().assess(canary.id, ORG, 'monitor')).toMatchObject({ action: 'rolled_back', evaluationId: 'recent-fail' });
    });
  });

  describe('rotation window', () => {
    function rotation() {
      const promoter = { transition: vi.fn() };
      const decisions = { recordPlatform: vi.fn(), permitCanaryRotation: () => ({ ok: true as const, level: 'auto-promote' as const }) };
      const service = new CanaryRotationService(
        releases, new EvalRepo(db), promoter, { append: vi.fn() }, decisions, (work) => db.transaction(work)(), () => NOW,
      );
      return { service, promoter };
    }

    it('without a window still raises a canary on a pass however old', () => {
      const canary = seedRelease(db, 'cap-1', 2, 'canary');
      finished(canary.id, 'old-pass', 'passed', 0.9, 30 * 86_400);

      expect(rotation().service.rotate(canary.id, ORG, 'sched-1')).toEqual({ action: 'raised', fromPercent: 10, toPercent: 35 });
    });

    it('waits, saying so, when no evaluation finished within the window', () => {
      const canary = seedRelease(db, 'cap-1', 2, 'canary');
      withWindow(canary.id, 600);
      finished(canary.id, 'old-pass', 'passed', 0.9, 601);

      expect(rotation().service.rotate(canary.id, ORG, 'sched-1')).toEqual({
        action: 'skipped',
        reason: 'no evaluation finished within the canary window (the last 600s)',
      });
      expect(releases.findByIdInOrg(canary.id, ORG)?.canaryPercent).toBe(10);
    });

    it('raises on a pass within the window', () => {
      const canary = seedRelease(db, 'cap-1', 2, 'canary');
      withWindow(canary.id, 600);
      finished(canary.id, 'recent-pass', 'passed', 0.9, 599);

      expect(rotation().service.rotate(canary.id, ORG, 'sched-1')).toEqual({ action: 'raised', fromPercent: 10, toPercent: 35 });
    });

    it('does not let an older pass outside the window stand in for a failure within it', () => {
      const canary = seedRelease(db, 'cap-1', 2, 'canary');
      withWindow(canary.id, 600);
      finished(canary.id, 'old-pass', 'passed', 0.9, 6000);
      finished(canary.id, 'recent-fail', 'failed', 0.1, 30);

      expect(rotation().service.rotate(canary.id, ORG, 'sched-1')).toMatchObject({ action: 'skipped', reason: expect.stringContaining('failed') });
    });
  });
});
