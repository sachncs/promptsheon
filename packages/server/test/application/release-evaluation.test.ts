import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { createReleaseEvaluationGate } from '../../src/application/release-evaluation.js';
import { ReleaseRepo } from '../../src/repos/release.js';
import { EvalRepo } from '../../src/repos/eval.js';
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
    gate = createReleaseEvaluationGate(new EvalRepo(db));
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
});
