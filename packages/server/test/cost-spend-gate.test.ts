import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { CostCapExceededError, SpendGate, admitModelCall, costCapRefusalOf, estimateCallCostUsd, promptUsageOfCompletion, type CostLimitConfig, type ObservedModelCall } from '../src/hardening/cost-caps.js';
import { evidenceModelCallObserver } from '../src/observability/model-call-observer.js';
import { EvidenceRepo } from '../src/repos/evidence.js';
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

  it('books the estimated share of a settlement apart, as an estimate the caps still count', () => {
    const gate = new SpendGate(config);
    const reservation = gate.reserve(scope, 0.09);
    if (!reservation.ok) throw new Error(reservation.reason);
    const prompt = { promptTokens: 100, cacheReadTokens: 40, cacheWriteTokens: 0 };
    reservation.hold.settle(0.09, prompt, 0.06);
    const rows = db.prepare('SELECT cost_usd AS costUsd, prompt_tokens AS promptTokens, estimated FROM cost_ledger ORDER BY estimated').all();
    expect(rows).toEqual([
      { costUsd: expect.closeTo(0.03, 12), promptTokens: 100, estimated: 0 },
      { costUsd: expect.closeTo(0.06, 12), promptTokens: null, estimated: 1 },
    ]);
    expect(config.ledger.todayUsed('org-1')).toBeCloseTo(0.09, 12);
  });

  it('books no more as an estimate than was settled', () => {
    const gate = new SpendGate(config);
    const reservation = gate.reserve(scope, 0.09);
    if (!reservation.ok) throw new Error(reservation.reason);
    reservation.hold.settle(0.05, undefined, 0.08);
    expect(new SqliteCostLedger(db).spendBetween(0, Number.MAX_SAFE_INTEGER)).toEqual({ totalUsd: expect.closeTo(0.05, 12), estimatedUsd: expect.closeTo(0.05, 12) });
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

describe('admitModelCall observer', () => {
  let db: Database.Database;
  let config: CostLimitConfig;
  let seen: ObservedModelCall[];
  const call = { modelId: 'claude-haiku-5-5', promptChars: 400, maxOutputTokens: 100 };
  const observedGate = (overrides: Partial<CostLimitConfig> = {}): SpendGate =>
    new SpendGate({ ...config, ...overrides }, { observer: { observe: (observed) => { seen.push(observed); } } });

  beforeEach(() => {
    db = buildTestDb();
    config = { perInvocationUsd: 0.1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger: new SqliteCostLedger(db) };
    seen = [];
  });
  afterEach(() => { db.close(); });

  it('reports a settled call once, with its cost and prompt usage', () => {
    const hold = admitModelCall(observedGate(), scope, call);
    const prompt = { promptTokens: 120, cacheReadTokens: 20, cacheWriteTokens: 0 };
    hold.settle(0.003, prompt);
    hold.settle(0.5);
    expect(seen).toEqual([expect.objectContaining({ scope, modelId: 'claude-haiku-5-5', outcome: 'settled', usageReported: true, costUsd: 0.003, prompt })]);
    expect(config.ledger.todayUsed('org-1')).toBeCloseTo(0.003, 9);
  });

  it('marks a call settled without a usage report, so an estimate is never mistaken for a measurement', () => {
    admitModelCall(observedGate(), scope, call).settle(0.002);
    expect(seen).toEqual([expect.objectContaining({ outcome: 'settled', usageReported: false, costUsd: 0.002 })]);
  });

  it.each([
    ['an unpriced model', () => admitModelCall(observedGate(), scope, { ...call, modelId: 'no-such-model' }), 'no-such-model'],
    ['a call over the caps', () => admitModelCall(observedGate({ perInvocationUsd: 0.000001 }), scope, call), 'per-invocation'],
    ['a call with no organization', () => admitModelCall(observedGate(), { orgId: undefined, capabilityId: 'cap-1' }, call), 'organization'],
  ])('reports the refusal of %s with its reason', (_label, admit, reason) => {
    expect(admit).toThrow(CostCapExceededError);
    expect(seen).toEqual([expect.objectContaining({ outcome: 'refused', usageReported: false, costUsd: 0, reason: expect.stringContaining(reason) })]);
  });

  it('records admitted and refused calls as model.called evidence without prompt or output text', () => {
    const evidence = new EvidenceRepo(db);
    const gate = new SpendGate(config, { observer: evidenceModelCallObserver({ record: (input) => { evidence.append(input); } }) });
    admitModelCall(gate, scope, call).settle(0.003, { promptTokens: 120, cacheReadTokens: 20, cacheWriteTokens: 0 });
    expect(() => admitModelCall(gate, scope, { ...call, modelId: 'no-such-model' })).toThrow(CostCapExceededError);
    expect(() => admitModelCall(gate, { orgId: undefined, capabilityId: 'cap-1' }, call)).toThrow(CostCapExceededError);

    const rows = evidence.listByOrganization('org-1', { eventType: 'model.called' });
    expect(rows.map((row) => row.payload)).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'spend-gate', capabilityId: 'cap-1', model: 'claude-haiku-5-5', attempt: 1, fallback: false, outcome: 'settled', usageReported: true, promptTokens: 120, cacheReadTokens: 20 }),
      expect.objectContaining({ outcome: 'refused', model: 'no-such-model', reason: expect.stringContaining('no-such-model') }),
    ]));
    // The call with no organization has no tenant to record under.
    expect(rows).toHaveLength(2);
    expect(Object.keys(rows[0]?.payload as object)).not.toEqual(expect.arrayContaining(['prompt', 'output', 'text']));
  });
});

describe('cost-cap refusals', () => {
  it('names the refusal for routes: code, status and the reason in the message', () => {
    const refusal = new CostCapExceededError('org-daily cap reached');
    expect(refusal).toMatchObject({ code: 'COST_CAP_EXCEEDED', statusCode: 402, name: 'CostCapExceededError', reason: 'org-daily cap reached' });
    expect(refusal.message).toBe('model call refused by the cost caps: org-daily cap reached');
  });

  it('finds a refusal wrapped in causes, and nothing in an unrelated or circular chain', () => {
    const refusal = new CostCapExceededError('cap');
    expect(costCapRefusalOf(new Error('agent failed', { cause: new Error('model failed', { cause: refusal }) }))).toBe(refusal);
    expect(costCapRefusalOf(new Error('network down'))).toBeUndefined();
    expect(costCapRefusalOf('not an error')).toBeUndefined();
    const loop = new Error('loop');
    loop.cause = new Error('back', { cause: loop });
    expect(costCapRefusalOf(loop)).toBeUndefined();
  });

  it('refuses a billable call with no spend gate, saying so', () => {
    expect(() => admitModelCall(undefined, scope, { modelId: 'claude-haiku-5-5', promptChars: 1, maxOutputTokens: 1 })).toThrow('no spend gate is configured for billable model calls');
  });

  it('will not extend a hold that has already settled', () => {
    const db = buildTestDb();
    try {
      const reservation = new SpendGate({ perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger: new SqliteCostLedger(db) }).reserve(scope, 0.01);
      if (!reservation.ok) throw new Error(reservation.reason);
      reservation.hold.settle(0.01);
      expect(reservation.hold.extend(0.01)).toBe('spend already settled');
    } finally {
      db.close();
    }
  });
});

describe('promptUsageOfCompletion', () => {
  it('keeps the cache split a completion reports and counts a missing one as zero', () => {
    expect(promptUsageOfCompletion({ promptTokens: 10, cacheReadTokens: 4, cacheWriteTokens: 2 })).toEqual({ promptTokens: 10, cacheReadTokens: 4, cacheWriteTokens: 2 });
    expect(promptUsageOfCompletion({ promptTokens: 10 })).toEqual({ promptTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 });
  });
});
