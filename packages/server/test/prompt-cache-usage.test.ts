import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import type Database from 'better-sqlite3';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { SpendGate, promptUsageOfCompletion, promptUsageOfStrands } from '../src/hardening/cost-caps.js';
import { registerAnalyticsRoutes } from '../src/routes/analytics.js';
import { buildTestDb } from './helpers/db.js';
import { testOrgContext } from './helpers/org-context.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const openDbs: Database.Database[] = [];
afterEach(() => { for (const db of openDbs.splice(0)) db.close(); });

function ledgerAt(clock: { now: number }): SqliteCostLedger {
  const db = buildTestDb();
  openDbs.push(db);
  return new SqliteCostLedger(db, () => clock.now);
}

describe('prompt-token split', () => {
  it('counts cached tokens into the prompt for Strands usage, whose input excludes them', () => {
    expect(promptUsageOfStrands({ inputTokens: 10, cacheReadInputTokens: 80, cacheWriteInputTokens: 5 }))
      .toEqual({ promptTokens: 95, cacheReadTokens: 80, cacheWriteTokens: 5 });
    expect(promptUsageOfStrands({ inputTokens: 10 })).toEqual({ promptTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 });
  });

  it('keeps a router completion\'s prompt total, which already includes cached tokens', () => {
    expect(promptUsageOfCompletion({ promptTokens: 95, cacheReadTokens: 80 })).toEqual({ promptTokens: 95, cacheReadTokens: 80, cacheWriteTokens: 0 });
  });
});

describe('SqliteCostLedger.cacheUsage', () => {
  it("reports each capability's hit rate for the organization over the window, busiest first", () => {
    const clock = { now: 10 * DAY_MS };
    const ledger = ledgerAt(clock);
    ledger.record('org-a', 'summarize', 0.01, { promptTokens: 1000, cacheReadTokens: 900, cacheWriteTokens: 0 });
    ledger.record('org-a', 'summarize', 0.02, { promptTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 800 });
    ledger.record('org-a', 'classify', 0.01, { promptTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 });
    ledger.record('org-a', 'classify', 0.01);
    ledger.record('org-b', 'summarize', 0.01, { promptTokens: 5000, cacheReadTokens: 5000, cacheWriteTokens: 0 });

    expect(ledger.cacheUsage('org-a', DAY_MS)).toEqual([
      { capabilityId: 'summarize', calls: 2, promptTokens: 2000, cacheReadTokens: 900, cacheWriteTokens: 800, hitRate: 0.45 },
      { capabilityId: 'classify', calls: 1, promptTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0, hitRate: 0 },
    ]);
  });

  it('leaves out calls older than the window', () => {
    const clock = { now: 10 * DAY_MS };
    const ledger = ledgerAt(clock);
    ledger.record('org-a', 'summarize', 0.01, { promptTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 0 });
    clock.now += 2 * HOUR_MS;
    expect(ledger.cacheUsage('org-a', HOUR_MS)).toEqual([]);
    expect(ledger.cacheUsage('org-a', 3 * HOUR_MS)).toHaveLength(1);
  });

  it('refuses a split that is negative, fractional or caches more than the prompt', () => {
    const ledger = ledgerAt({ now: DAY_MS });
    expect(() => ledger.record('org-a', 'c', 0.01, { promptTokens: -1, cacheReadTokens: 0, cacheWriteTokens: 0 })).toThrow(/prompt tokens/);
    expect(() => ledger.record('org-a', 'c', 0.01, { promptTokens: 1.5, cacheReadTokens: 0, cacheWriteTokens: 0 })).toThrow(/prompt tokens/);
    expect(() => ledger.record('org-a', 'c', 0.01, { promptTokens: 10, cacheReadTokens: 8, cacheWriteTokens: 5 })).toThrow(/prompt tokens/);
  });

  it('is fed by a settled spend hold', () => {
    const ledger = ledgerAt({ now: DAY_MS });
    const gate = new SpendGate({ perInvocationUsd: 1, orgDailyUsd: 10, capabilityDailyUsd: 10, ledger });
    const reservation = gate.reserve({ orgId: 'org-a', capabilityId: 'summarize' }, 0.1);
    if (!reservation.ok) throw new Error(reservation.reason);
    reservation.hold.settle(0.05, { promptTokens: 200, cacheReadTokens: 150, cacheWriteTokens: 0 });
    expect(ledger.cacheUsage('org-a', DAY_MS)).toEqual([expect.objectContaining({ capabilityId: 'summarize', cacheReadTokens: 150, hitRate: 0.75 })]);
  });
});

describe('GET /api/analytics/prompt-cache', () => {
  async function appFor(orgId: string | undefined) {
    const cacheUsage = vi.fn().mockReturnValue([]);
    const app = Fastify({ logger: false });
    if (orgId) app.addHook('preHandler', (request, _reply, done) => { request.orgContext = testOrgContext(orgId); done(); });
    registerAnalyticsRoutes(app, { repo: { perDay: vi.fn(), leaderboardByOrg: vi.fn(), orgTotals: vi.fn() } as never, promptCache: { cacheUsage } });
    await app.ready();
    return { app, cacheUsage };
  }

  it("reports only the caller's organization, over 1 to 7 days", async () => {
    const { app, cacheUsage } = await appFor('org-a');
    const response = await app.inject({ method: 'GET', url: '/api/analytics/prompt-cache?days=3' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ orgId: 'org-a', days: 3, capabilities: [] });
    expect(cacheUsage).toHaveBeenCalledWith('org-a', 3 * DAY_MS);
    expect((await app.inject({ method: 'GET', url: '/api/analytics/prompt-cache?days=8' })).statusCode).toBe(422);
    await app.close();
  });

  it('needs an organization context', async () => {
    const { app, cacheUsage } = await appFor(undefined);
    expect((await app.inject({ method: 'GET', url: '/api/analytics/prompt-cache' })).statusCode).toBe(401);
    expect(cacheUsage).not.toHaveBeenCalled();
    await app.close();
  });
});
