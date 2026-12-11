import { describe, expect, it, vi } from 'vitest';
import type { EvalRun, Schedule } from '@promptsheon/shared';
import { DRIFT_DROP, detectScoreDrift } from '../src/evaluation/score-drift.js';
import { buildEvalScheduleHandler } from '../src/scheduler/release-schedules.js';

function run(id: string, day: number, score: number, overrides: Partial<EvalRun> = {}): EvalRun {
  const startedAt = `2026-12-${String(day).padStart(2, '0')}T00:00:00.000Z`;
  return { id, releaseId: 'rel-1', datasetId: 'ds-1', source: 'release', scorer: 'deterministic', score, passed: 0, failed: 0, total: 10, status: 'passed', startedAt, finishedAt: startedAt, ...overrides };
}

const steady = [run('a', 1, 0.9), run('b', 2, 0.92), run('c', 3, 0.88), run('d', 4, 0.9)];

describe('detectScoreDrift', () => {
  it('flags a run that falls more than the drift margin below the median of recent runs, even while passing', () => {
    expect(detectScoreDrift(run('e', 5, 0.75), steady)).toEqual({ runId: 'e', datasetId: 'ds-1', score: 0.75, baseline: 0.9, baselineRuns: 4 });
  });

  it('treats a drop within the margin as noise', () => {
    expect(detectScoreDrift(run('e', 5, 0.9 - DRIFT_DROP), steady)).toBeNull();
  });

  it('needs three earlier finished runs on the same dataset before judging', () => {
    const thin = [run('a', 1, 0.9), run('b', 2, 0.9), run('x', 3, 0.9, { datasetId: 'other' }), run('y', 3, 0.9, { status: 'error' }), run('z', 3, 0.9, { status: 'running' })];
    expect(detectScoreDrift(run('e', 5, 0.1), thin)).toBeNull();
  });

  it('ignores the run itself and later runs, and uses only the five most recent earlier runs', () => {
    const history = [run('old1', 1, 0.1), run('old2', 2, 0.1), ...[3, 4, 5, 6, 7].map((day) => run(`r${day}`, day, 0.9)), run('later1', 20, 0.1), run('later2', 21, 0.1), run('later3', 22, 0.1)];
    const current = run('e', 10, 0.7);
    expect(detectScoreDrift(current, [...history, current])).toMatchObject({ baseline: 0.9, baselineRuns: 5 });
  });

  it('does not judge an unfinished or errored run', () => {
    expect(detectScoreDrift(run('e', 5, 0, { status: 'error' }), steady)).toBeNull();
  });
});

describe('eval schedule drift alerts', () => {
  const schedule: Schedule = {
    id: 'sched-1', workspaceId: 'ws-a', releaseId: 'rel-1', kind: 'eval', cron: '0 * * * *', webhookPath: '',
    nextFireAt: '2026-12-05T01:00:00.000Z', lastFireAt: null, firedCount: 0, enabled: true,
    createdAt: '2026-12-01T00:00:00.000Z', createdBy: 'user-1',
  };

  it("warns and alerts only the release's organization when a scheduled run drifts", async () => {
    const current = run('e', 5, 0.6);
    const broadcast = vi.fn();
    const warn = vi.fn();
    const handler = buildEvalScheduleHandler({
      workspaces: { findOrganizationId: () => 'org-a' },
      evaluations: { run: async () => ({ kind: 'completed', runs: [current] }) },
      history: { findRunsByReleaseIdInOrg: (releaseId, organizationId) => (releaseId === 'rel-1' && organizationId === 'org-a' ? [current, ...steady] : []) },
      alerts: { broadcast },
      logger: { info: vi.fn(), warn },
    });

    await handler(schedule);

    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ runId: 'e', baseline: 0.9, score: 0.6 }), 'scheduled evaluation scored below the release baseline');
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'status', data: expect.objectContaining({ kind: 'score_drift', releaseId: 'rel-1', runId: 'e' }) }),
      'org-a',
    );
  });

  it('stays quiet when the scheduled run is in line with its history', async () => {
    const broadcast = vi.fn();
    const current = run('e', 5, 0.89);
    const handler = buildEvalScheduleHandler({
      workspaces: { findOrganizationId: () => 'org-a' },
      evaluations: { run: async () => ({ kind: 'completed', runs: [current] }) },
      history: { findRunsByReleaseIdInOrg: () => [current, ...steady] },
      alerts: { broadcast },
      logger: { info: vi.fn(), warn: vi.fn() },
    });
    await handler(schedule);
    expect(broadcast).not.toHaveBeenCalled();
  });
});
