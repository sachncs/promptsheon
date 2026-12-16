import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { buildTestDb } from './helpers/db.js';

const HOUR_MS = 60 * 60 * 1000;

describe('SqliteCostLedger', () => {
  let db: Database.Database;
  let clock: number;
  let ledger: SqliteCostLedger;

  beforeEach(() => {
    db = buildTestDb();
    clock = Date.UTC(2026, 11, 9, 12);
    ledger = new SqliteCostLedger(db, () => clock);
  });
  afterEach(() => { db.close(); });

  it('sums spend per organisation and per capability', () => {
    ledger.record('o1', 'c1', 0.1);
    ledger.record('o1', 'c1', 0.2);
    ledger.record('o1', 'c2', 0.3);
    ledger.record('o2', 'c1', 5);
    expect(ledger.todayUsed('o1', 'c1')).toBeCloseTo(0.3, 10);
    expect(ledger.todayUsed('o1', 'c2')).toBeCloseTo(0.3, 10);
    expect(ledger.todayUsed('o1')).toBeCloseTo(0.6, 10);
    expect(ledger.todayUsed('unknown')).toBe(0);
  });

  it('survives a restart: a new ledger over the same database sees earlier spend', () => {
    ledger.record('o1', 'c1', 0.9);
    const restarted = new SqliteCostLedger(db, () => clock);
    expect(restarted.todayUsed('o1')).toBeCloseTo(0.9, 10);
  });

  it('counts only the trailing 24 hours', () => {
    ledger.record('o1', 'c1', 1);
    clock += 23 * HOUR_MS;
    ledger.record('o1', 'c1', 2);
    expect(ledger.todayUsed('o1')).toBeCloseTo(3, 10);
    clock += 2 * HOUR_MS;
    expect(ledger.todayUsed('o1')).toBeCloseTo(2, 10);
  });

  it('prunes entries too old to matter', () => {
    ledger.record('o1', 'c1', 1);
    clock += 8 * 24 * HOUR_MS;
    ledger.record('o1', 'c1', 1);
    const rows = db.prepare('SELECT COUNT(*) AS n FROM cost_ledger').get() as { n: number };
    expect(rows.n).toBe(1);
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])('rejects an invalid cost of %s', (cost) => {
    expect(() => ledger.record('o1', 'c1', cost)).toThrow(/cost/i);
    expect(ledger.todayUsed('o1')).toBe(0);
    expect(rollups()).toEqual([]);
  });

  function rollups(): Array<{ org_id: string; capability_id: string; day: string; cost_usd: number; calls: number }> {
    return db.prepare('SELECT org_id, capability_id, day, cost_usd, calls FROM capability_cost_rollups ORDER BY day, org_id, capability_id').all() as never;
  }

  it('rolls every booked call up into its organization, capability and UTC day, estimated spend included', () => {
    ledger.record('o1', 'c1', 0.1);
    ledger.record('o1', 'c1', 0.2, undefined, 'estimated');
    ledger.record('o2', 'c1', 5);
    clock += 13 * HOUR_MS; // 2026-12-10T01:00Z
    ledger.record('o1', 'c1', 0.4);
    expect(rollups()).toEqual([
      { org_id: 'o1', capability_id: 'c1', day: '2026-12-09', cost_usd: expect.closeTo(0.3, 10), calls: 2 },
      { org_id: 'o2', capability_id: 'c1', day: '2026-12-09', cost_usd: 5, calls: 1 },
      { org_id: 'o1', capability_id: 'c1', day: '2026-12-10', cost_usd: 0.4, calls: 1 },
    ]);
  });

  it('keeps the daily rollup after the call rows behind it are pruned', () => {
    ledger.record('o1', 'c1', 1);
    clock += 8 * 24 * HOUR_MS;
    ledger.record('o1', 'c1', 2);
    expect(rollups().map((row) => [row.day, row.cost_usd])).toEqual([['2026-12-09', 1], ['2026-12-17', 2]]);
  });
});
