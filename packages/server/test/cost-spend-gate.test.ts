import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { SpendGate, estimateCallCostUsd, type CostLimitConfig } from '../src/hardening/cost-caps.js';
import { computeCostUsd } from '../src/llm/pricing.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { buildTestDb } from './helpers/db.js';

const scope = { orgId: 'org-1', capabilityId: 'cap-1' };

describe('SpendGate', () => {
  let db: Database.Database;
  let config: CostLimitConfig;

  beforeEach(() => {
    db = buildTestDb();
    config = { perInvocationUsd: 0.1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger: new SqliteCostLedger(db) };
  });
  afterEach(() => { db.close(); });

  it('holds an estimate so concurrent reservations cannot share the same headroom', () => {
    const gate = new SpendGate({ ...config, orgDailyUsd: 0.15 });
    const first = gate.reserve(scope, 0.1);
    expect(first.ok).toBe(true);
    expect(gate.reserve(scope, 0.1)).toMatchObject({ ok: false, reason: expect.stringContaining('org-daily') });
  });

  it('records the actual spend once and frees the held estimate', () => {
    const gate = new SpendGate(config);
    const reservation = gate.reserve(scope, 0.09);
    if (!reservation.ok) throw new Error(reservation.reason);
    reservation.hold.settle(0.02);
    reservation.hold.settle(0.5);
    expect(config.ledger.todayUsed('org-1')).toBeCloseTo(0.02, 9);
    expect(gate.reserve({ ...scope, capabilityId: 'cap-2' }, 0.1).ok).toBe(true);
  });

  it('refuses an estimate above the per-invocation cap', () => {
    expect(new SpendGate(config).reserve(scope, 0.11)).toMatchObject({ ok: false, reason: expect.stringContaining('per-invocation') });
  });

  it('extends a hold only while the daily caps have room', () => {
    const gate = new SpendGate({ ...config, orgDailyUsd: 0.2 });
    const reservation = gate.reserve(scope, 0.1);
    if (!reservation.ok) throw new Error(reservation.reason);
    expect(reservation.hold.extend(0.05)).toBeUndefined();
    expect(reservation.hold.heldUsd()).toBeCloseTo(0.15, 9);
    expect(reservation.hold.extend(0.1)).toContain('org-daily');
    reservation.hold.settle(0);
    expect(gate.reserve(scope, 0.1).ok).toBe(true);
  });
});

describe('estimateCallCostUsd', () => {
  it('prices a quarter token per prompt character plus the whole output budget', () => {
    expect(estimateCallCostUsd('claude-haiku-5-5', 4000, 100)).toBe(computeCostUsd('claude-haiku-5-5', { inputTokens: 1000, outputTokens: 100 }));
  });

  it('counts an unpriced model as free', () => {
    expect(estimateCallCostUsd('no-such-model', 4000, 100)).toBe(0);
  });
});
