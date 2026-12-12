import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import type { EvalRun } from '@promptsheon/shared';
import { assessEvaluationHistory, createReleaseEvaluationGate } from '../../src/application/release-evaluation.js';
import { ReleaseRepo } from '../../src/repos/release.js';
import { EvalRepo } from '../../src/repos/eval.js';
import { DatasetRepo } from '../../src/repos/dataset.js';
import { releaseEvaluationSource } from '../../src/composition.js';
import { buildTestDb } from '../helpers/db.js';
import { seedCapability, seedEvalRun, seedRelease } from './release-fixtures.js';

describe('release evaluation gate', () => {
  let db: Database.Database;
  let releaseId: string;
  let datasetId: string;
  let gate: ReturnType<typeof createReleaseEvaluationGate>;

  beforeEach(() => {
    db = buildTestDb();
    datasetId = seedCapability(db, 'org-1', 'cap-1').datasetId;
    releaseId = seedRelease(new ReleaseRepo(db), 'cap-1', 1, 'approved').id;
    gate = createReleaseEvaluationGate(releaseEvaluationSource({ release: new ReleaseRepo(db), eval: new EvalRepo(db), dataset: new DatasetRepo(db) }));
  });
  afterEach(() => db.close());

  const run = (id: string, status: 'running' | 'passed' | 'failed' | 'error', score: number, startedAt: string) =>
    seedEvalRun(db, { id, releaseId, datasetId, status, score, startedAt });

  it('rejects a release that was never evaluated', () => {
    expect(gate.hasPassingEvaluation(releaseId, 'org-1')).toBe(false);
  });

  it('accepts a newest completed run that passed above the floor', () => {
    run('e1', 'passed', 0.9, '2026-02-01T00:00:00Z');
    expect(gate.hasPassingEvaluation(releaseId, 'org-1')).toBe(true);
  });

  it('rejects a stale pass followed by a later failure', () => {
    run('e1', 'passed', 0.9, '2026-02-01T00:00:00Z');
    run('e2', 'failed', 0.2, '2026-02-02T00:00:00Z');
    expect(gate.hasPassingEvaluation(releaseId, 'org-1')).toBe(false);
  });

  it('rejects a passed run whose score is below the floor', () => {
    run('e1', 'passed', 0.5, '2026-02-01T00:00:00Z');
    expect(gate.hasPassingEvaluation(releaseId, 'org-1')).toBe(false);
  });

  it('ignores a newer running run and judges the newest completed one', () => {
    run('e1', 'passed', 0.9, '2026-02-01T00:00:00Z');
    run('e2', 'running', 0, '2026-02-02T00:00:00Z');
    expect(gate.hasPassingEvaluation(releaseId, 'org-1')).toBe(true);
  });

  it('rejects a release whose only run is still running', () => {
    run('e1', 'running', 0, '2026-02-01T00:00:00Z');
    expect(gate.hasPassingEvaluation(releaseId, 'org-1')).toBe(false);
  });

  it('rejects an errored newest run', () => {
    run('e1', 'passed', 0.9, '2026-02-01T00:00:00Z');
    run('e2', 'error', 0, '2026-02-02T00:00:00Z');
    expect(gate.hasPassingEvaluation(releaseId, 'org-1')).toBe(false);
  });

  it('does not see another organization\'s runs', () => {
    run('e1', 'passed', 0.9, '2026-02-01T00:00:00Z');
    expect(gate.hasPassingEvaluation(releaseId, 'org-2')).toBe(false);
  });

  it('ignores runs scored on outputs a caller supplied, which never executed the release', () => {
    seedEvalRun(db, { id: 'e1', releaseId, datasetId, status: 'passed', score: 1, startedAt: '2026-02-01T00:00:00Z', source: 'external' });
    expect(gate.hasPassingEvaluation(releaseId, 'org-1')).toBe(false);
  });

  describe('with several datasets', () => {
    const second = 'ds-cap-1-sealed';
    beforeEach(() => {
      db.prepare("INSERT INTO datasets (id, capability_id, name, description, sealed, created_at, updated_at) VALUES (?, 'cap-1', 'Sealed', '', 1, '2026-01-01', '2026-01-01')").run(second);
    });
    const runOn = (id: string, dataset: string, status: 'running' | 'passed' | 'failed', score: number, startedAt: string) =>
      seedEvalRun(db, { id, releaseId, datasetId: dataset, status, score, startedAt });

    it('passes only when every dataset\'s newest finished run passes', () => {
      runOn('a', datasetId, 'passed', 0.9, '2026-02-01T00:00:00Z');
      runOn('b', second, 'passed', 0.8, '2026-02-01T00:00:01Z');
      expect(gate.hasPassingEvaluation(releaseId, 'org-1')).toBe(true);
    });

    it('does not let a later pass on one dataset hide a failure on another', () => {
      runOn('a', second, 'failed', 0.2, '2026-02-01T00:00:00Z');
      runOn('b', datasetId, 'passed', 0.95, '2026-02-02T00:00:00Z');
      expect(gate.hasPassingEvaluation(releaseId, 'org-1')).toBe(false);
    });

    it('rejects a release with a dataset that was never evaluated', () => {
      runOn('a', datasetId, 'passed', 0.95, '2026-02-01T00:00:00Z');
      expect(gate.hasPassingEvaluation(releaseId, 'org-1')).toBe(false);
    });
  });
});

describe('assessing evaluation history', () => {
  const at = (id: string, datasetId: string, status: EvalRun['status'], score: number, startedAt: string, source: EvalRun['source'] = 'release'): EvalRun => ({
    id, releaseId: 'r1', datasetId, source, scorer: 's', score, passed: 0, failed: 0, total: 1, status, startedAt, finishedAt: null, startedBy: null, error: null,
  });

  it('reports the weakest passing run, so monitors see the lowest score', () => {
    const result = assessEvaluationHistory([at('a', 'd1', 'passed', 0.95, '1'), at('b', 'd2', 'passed', 0.75, '2')]);
    expect(result).toMatchObject({ verdict: 'pass', run: { id: 'b' } });
  });

  it('is pending while a dataset has only an unfinished run, and fails at once on a failed one', () => {
    expect(assessEvaluationHistory([at('a', 'd1', 'passed', 0.9, '1'), at('b', 'd2', 'running', 0, '2')]).verdict).toBe('pending');
    expect(assessEvaluationHistory([at('a', 'd1', 'failed', 0.1, '1'), at('b', 'd2', 'running', 0, '2')])).toMatchObject({ verdict: 'fail', run: { id: 'a' } });
  });

  it('counts only the product\'s own runs, and needs every named dataset', () => {
    expect(assessEvaluationHistory([at('a', 'd1', 'passed', 1, '1', 'external')]).verdict).toBe('none');
    expect(assessEvaluationHistory([at('a', 'd1', 'passed', 1, '1')], 0.7, ['d1', 'd2']).verdict).toBe('none');
    expect(assessEvaluationHistory([at('a', 'd1', 'passed', 1, '1')], 0.7, []).verdict).toBe('none');
  });
});
