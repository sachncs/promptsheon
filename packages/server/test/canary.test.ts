import { describe, it, expect } from 'vitest';
import { canaryRequestContextOf, selectByCanary } from '../src/application/canary-routing.js';

describe('selectByCanary', () => {
  it('returns null on empty pool', () => {
    expect(selectByCanary([])).toBeNull();
  });

  it('returns the only release when pool has one', () => {
    expect(selectByCanary([{ id: 'r1', canaryPercent: 50 }])).toBe('r1');
  });

  it('returns the only release even at 0% canary', () => {
    expect(selectByCanary([{ id: 'r1', canaryPercent: 0 }])).toBe('r1');
  });

  it('respects weighted distribution: 100% always picks r1', () => {
    const rng = () => 0.5;
    for (let i = 0; i < 50; i++) {
      expect(selectByCanary([
        { id: 'r1', canaryPercent: 100 },
        { id: 'r2', canaryPercent: 0 },
      ], {}, rng)).toBe('r1');
    }
  });

  it('respects weighted distribution: 30/70 split', () => {
    let r1Count = 0;
    let r2Count = 0;
    for (let i = 0; i < 1000; i++) {
      const id = selectByCanary([
        { id: 'r1', canaryPercent: 30 },
        { id: 'r2', canaryPercent: 70 },
      ]);
      if (id === 'r1') r1Count++;
      if (id === 'r2') r2Count++;
    }
    expect(r1Count).toBeGreaterThan(200);
    expect(r1Count).toBeLessThan(400);
    expect(r2Count).toBeGreaterThan(600);
    expect(r2Count).toBeLessThan(800);
  });

  it('falls back to last release if rng exceeds total', () => {
    const rng = () => 0.99999;
    expect(selectByCanary([
      { id: 'r1', canaryPercent: 50 },
      { id: 'r2', canaryPercent: 50 },
    ], {}, rng)).toBe('r2');
  });

  it('returns first release if all canaryPercents are 0', () => {
    const rng = () => 0.5;
    expect(selectByCanary([
      { id: 'r1', canaryPercent: 0 },
      { id: 'r2', canaryPercent: 0 },
    ], {}, rng)).toBe('r1');
  });
});

describe('selectByCanary with canaries and segments', () => {
  const STABLE = { id: 'stable', canaryPercent: 0 };
  const beta = { id: 'canary', canaryPercent: 30, canaryOf: 'stable', segmentExpr: 'header.x-segment-cohort == "beta"' };
  const betaRequest = { organizationId: 'org', headers: { 'x-segment-cohort': 'beta' } };
  const otherRequest = { organizationId: 'org', headers: { 'x-segment-cohort': 'ga' } };
  /** An rng returning `values` in turn. */
  const sequence = (...values: number[]) => () => {
    const value = values.shift();
    if (value === undefined) throw new Error('rng called more often than expected');
    return value;
  };

  it('never sends a request outside the segment to the canary, whatever the draw', () => {
    for (const draw of [0, 0.1, 0.29, 0.5, 0.99]) {
      expect(selectByCanary([STABLE, beta], otherRequest, () => draw)).toBe('stable');
      expect(selectByCanary([STABLE, beta], {}, () => draw)).toBe('stable');
    }
  });

  it('applies the canary percent within the segment', () => {
    expect(selectByCanary([STABLE, beta], betaRequest, sequence(0))).toBe('canary');
    expect(selectByCanary([STABLE, beta], betaRequest, sequence(0.2999))).toBe('canary');
    expect(selectByCanary([STABLE, beta], betaRequest, sequence(0.3))).toBe('stable');
    expect(selectByCanary([STABLE, beta], betaRequest, sequence(0.99))).toBe('stable');
  });

  it('sends a matching share of segment traffic to the canary', () => {
    let draws = 0;
    const evenly = () => (draws++ % 100) / 100;
    let canary = 0;
    for (let i = 0; i < 100; i++) if (selectByCanary([STABLE, beta], betaRequest, evenly) === 'canary') canary++;
    expect(canary).toBe(30);
  });

  it('targets every request when the canary has no segment', () => {
    const untargeted = { id: 'canary', canaryPercent: 50, canaryOf: 'stable', segmentExpr: null };
    expect(selectByCanary([STABLE, untargeted], {}, sequence(0.49))).toBe('canary');
    expect(selectByCanary([STABLE, untargeted], {}, sequence(0.5))).toBe('stable');
  });

  it('gives a canary at 0% no traffic and a canary at 100% all of its segment', () => {
    expect(selectByCanary([STABLE, { ...beta, canaryPercent: 0 }], betaRequest, sequence(0))).toBe('stable');
    expect(selectByCanary([STABLE, { ...beta, canaryPercent: 100 }], betaRequest, sequence(0.9999))).toBe('canary');
  });

  it('serves no one from a canary whose stored segment no longer parses', () => {
    expect(selectByCanary([STABLE, { ...beta, segmentExpr: 'tenant == "beta"' }], betaRequest, sequence(0))).toBe('stable');
  });

  it('only diverts from the stable release the canary belongs to', () => {
    const pool = [{ id: 'a', canaryPercent: 50 }, { id: 'b', canaryPercent: 50 }, { ...beta, canaryOf: 'b', canaryPercent: 100 }];
    expect(selectByCanary(pool, betaRequest, sequence(0.1))).toBe('a');
    expect(selectByCanary(pool, betaRequest, sequence(0.6, 0))).toBe('canary');
  });

  it('routes nothing when only canaries are left in the pool', () => {
    expect(selectByCanary([beta], betaRequest, sequence(0))).toBeNull();
  });
});

describe('canaryRequestContextOf', () => {
  it('keeps only single-valued x-segment-* headers, lowercased, and the caller', () => {
    expect(canaryRequestContextOf({
      organizationId: 'org',
      userId: 'u-1',
      environment: 'prod',
      headers: { 'X-Segment-Cohort': 'beta', 'x-segment-many': ['a', 'b'], authorization: 'Bearer secret', 'x-api-key': 'secret' },
    })).toEqual({ organizationId: 'org', userId: 'u-1', environment: 'prod', headers: { 'x-segment-cohort': 'beta' } });
  });
});
