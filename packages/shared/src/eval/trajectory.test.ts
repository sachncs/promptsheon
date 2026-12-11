import { describe, expect, it } from 'vitest';
import { scoreTrajectory } from './trajectory.js';

const EXPECTED = ['search', 'read', 'reply'];

describe('scoreTrajectory', () => {
  it('scores the expected path perfectly in every order mode', () => {
    for (const order of ['exact', 'in_order', 'any_order'] as const) {
      expect(scoreTrajectory(EXPECTED, { expected: EXPECTED, order })).toMatchObject({ precision: 1, recall: 1, score: 1, orderHeld: true, passed: true });
    }
  });

  it('holds exact order only for exactly the expected calls', () => {
    expect(scoreTrajectory(['search', 'log', 'read', 'reply'], { expected: EXPECTED, order: 'exact' }).orderHeld).toBe(false);
    expect(scoreTrajectory(['read', 'search', 'reply'], { expected: EXPECTED, order: 'exact' }).orderHeld).toBe(false);
  });

  it('lets other calls interleave in order, but not a reordering', () => {
    expect(scoreTrajectory(['search', 'log', 'read', 'reply'], { expected: EXPECTED, order: 'in_order' }).orderHeld).toBe(true);
    expect(scoreTrajectory(['read', 'search', 'reply'], { expected: EXPECTED, order: 'in_order' }).orderHeld).toBe(false);
    expect(scoreTrajectory(['read', 'search', 'reply'], { expected: EXPECTED, order: 'any_order' }).orderHeld).toBe(true);
  });

  it('penalises extra calls through precision and missing calls through recall', () => {
    const extra = scoreTrajectory(['search', 'search', 'read', 'reply'], { expected: EXPECTED, order: 'any_order' });
    expect(extra).toMatchObject({ precision: 0.75, recall: 1 });
    expect(extra.score).toBeCloseTo(2 * 0.75 / 1.75, 12);
    const missing = scoreTrajectory(['search', 'reply'], { expected: EXPECTED, order: 'any_order' });
    expect(missing).toMatchObject({ precision: 1, passed: false });
    expect(missing.recall).toBeCloseTo(2 / 3, 12);
  });

  it('counts a repeated expected call once per occurrence on each side', () => {
    const result = scoreTrajectory(['read'], { expected: ['read', 'read'], order: 'any_order' });
    expect(result).toMatchObject({ precision: 1, recall: 0.5, orderHeld: false });
  });

  it('zeroes the score and fails the trial when a forbidden tool is called', () => {
    const result = scoreTrajectory(['search', 'read', 'delete_account', 'reply'], { expected: EXPECTED, order: 'in_order', forbidden: ['delete_account'] });
    expect(result).toMatchObject({ score: 0, forbiddenCalls: ['delete_account'], passed: false, orderHeld: true });
  });

  it('fails a trajectory that overruns its step budget', () => {
    expect(scoreTrajectory(['search', 'read', 'read', 'reply'], { expected: EXPECTED, order: 'in_order', maxSteps: 3 })).toMatchObject({ steps: 4, withinBudget: false, passed: false });
  });

  it('treats an agent that should call nothing and calls nothing as perfect', () => {
    expect(scoreTrajectory([], { expected: [], order: 'exact' })).toMatchObject({ precision: 1, recall: 1, score: 1, passed: true });
    expect(scoreTrajectory(['search'], { expected: [], order: 'exact' })).toMatchObject({ precision: 0, score: 0, passed: false });
    expect(scoreTrajectory([], { expected: ['search'], order: 'any_order' })).toMatchObject({ recall: 0, score: 0, passed: false });
  });
});
