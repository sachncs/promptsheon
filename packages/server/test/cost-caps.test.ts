import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { checkCostCap, recordCost, type CostLimitConfig } from '../src/hardening/cost-caps.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { buildTestDb } from './helpers/db.js';

describe('cost caps', () => {
  let db: Database.Database;
  let config: CostLimitConfig;

  beforeEach(() => {
    db = buildTestDb();
    config = { perInvocationUsd: 0.10, orgDailyUsd: 1.00, capabilityDailyUsd: 0.50, ledger: new SqliteCostLedger(db) };
  });
  afterEach(() => { db.close(); });

  const check = (estimatedCostUsd: number) => checkCostCap({ orgId: 'o1', capabilityId: 'c1', estimatedCostUsd, config });

  it('allows a call within all caps', () => {
    expect(check(0.01).allowed).toBe(true);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1])('fails closed on an unusable estimate (%s)', (estimate) => {
    const result = check(estimate);
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('estimate');
  });

  it('allows spend that lands exactly on a daily cap and blocks a cent past it', () => {
    recordCost('o1', 'c-other', 0.95, config);
    expect(check(0.05).allowed).toBe(true);
    expect(check(0.06)).toMatchObject({ allowed: false, reason: expect.stringContaining('org-daily') });

    recordCost('o2', 'c1', 0.45, config);
    const capability = (estimatedCostUsd: number) => checkCostCap({ orgId: 'o2', capabilityId: 'c1', estimatedCostUsd, config });
    expect(capability(0.05).allowed).toBe(true);
    expect(capability(0.06)).toMatchObject({ allowed: false, reason: expect.stringContaining('capability-daily') });
  });

  it('blocks per-invocation cap when estimate exceeds', () => {
    const result = check(0.50);
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('per-invocation');
  });

  it('blocks org-daily cap when total would exceed', () => {
    recordCost('o1', 'c9', 0.95, config);
    const result = check(0.10);
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('org-daily');
  });

  it('blocks capability-daily cap when total would exceed', () => {
    recordCost('o1', 'c1', 0.45, config);
    const result = check(0.10);
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('capability-daily');
  });

  it('keeps enforcing the cap after a restart because spend is persisted', () => {
    recordCost('o1', 'c1', 0.95, config);
    const restarted: CostLimitConfig = { ...config, ledger: new SqliteCostLedger(db) };
    expect(checkCostCap({ orgId: 'o1', capabilityId: 'c2', estimatedCostUsd: 0.10, config: restarted }).allowed).toBe(false);
  });

  it('does not let another organisation consume this one\'s budget', () => {
    recordCost('o2', 'c1', 0.95, config);
    expect(check(0.10).allowed).toBe(true);
  });
});
