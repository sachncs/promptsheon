import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnthropicCostReport, CostReportError } from '../src/llm/anthropic-cost-report.js';
import { CostReconciliationService } from '../src/application/cost-reconciliation-service.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { CostReconciliationRepo } from '../src/repos/cost-reconciliation.js';
import type { SpendBasis } from '../src/hardening/cost-caps.js';
import { buildTestDb } from './helpers/db.js';

const ADMIN_KEY = 'sk-ant-admin01-not-a-real-key';
const DAY_MS = 24 * 60 * 60 * 1000;
/** 2026-12-11T10:00Z: the latest settled day is 2026-12-09. */
const NOW = Date.UTC(2026, 11, 11, 10);
const DAY_START = Date.UTC(2026, 11, 9);

afterEach(() => { vi.restoreAllMocks(); });

/** A page of the cost endpoint, in the documented shape: amounts are decimal strings in cents. */
function costPage(amountsInCents: string[], more: { next?: string; refreshedAt?: string | null } = {}): Response {
  return new Response(JSON.stringify({
    data: amountsInCents.map((amount) => ({
      starting_at: '2026-12-09T00:00:00Z',
      ending_at: '2026-12-10T00:00:00Z',
      group: { model: null },
      cost: { currency: 'USD', amount, list_amount: amount, requests: 3 },
    })),
    has_more: more.next !== undefined,
    next_page: more.next ?? null,
    data_refreshed_at: more.refreshedAt === undefined ? '2026-12-10T20:00:00Z' : more.refreshedAt,
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('AnthropicCostReport', () => {
  it('sums every page in dollars, sending the admin key, beta and window', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(costPage(['41280.000000', '120.500000'], { next: 'page_2' }))
      .mockResolvedValueOnce(costPage(['99.500000']));
    const report = new AnthropicCostReport({ adminApiKey: ADMIN_KEY, apiKeyId: 'apikey_01' });

    const cost = await report.costBetween(new Date(DAY_START), new Date(DAY_START + DAY_MS));

    expect(cost.costUsd).toBeCloseTo(415, 9);
    expect(cost.refreshedAt?.toISOString()).toBe('2026-12-10T20:00:00.000Z');
    const [firstUrl, firstInit] = fetchMock.mock.calls[0]!;
    const url = new URL(String(firstUrl));
    expect(url.origin + url.pathname).toBe('https://api.anthropic.com/v1/organizations/analytics/cost');
    expect(url.searchParams.get('starting_at')).toBe('2026-12-09T00:00:00.000Z');
    expect(url.searchParams.get('ending_at')).toBe('2026-12-10T00:00:00.000Z');
    expect(url.searchParams.getAll('api_key_ids[]')).toEqual(['apikey_01']);
    expect(firstInit?.headers).toMatchObject({ 'x-api-key': ADMIN_KEY, 'anthropic-beta': 'analytics-usage-cost-2026-08-24' });
    expect(new URL(String(fetchMock.mock.calls[1]![0])).searchParams.get('page')).toBe('page_2');
  });

  it('reports no usage as zero with no refresh time', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(costPage([], { refreshedAt: null }));
    await expect(new AnthropicCostReport({ adminApiKey: ADMIN_KEY }).costBetween(new Date(DAY_START), new Date(DAY_START + DAY_MS)))
      .resolves.toEqual({ costUsd: 0, refreshedAt: null });
  });

  it('fails on an HTTP error or an unexpected shape without exposing the admin key', async () => {
    const report = new AnthropicCostReport({ adminApiKey: ADMIN_KEY });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('{"error":{"type":"authentication_error"}}', { status: 401 }));
    const unauthorised = await report.costBetween(new Date(DAY_START), new Date(DAY_START + DAY_MS)).catch((e: unknown) => e);
    expect(unauthorised).toBeInstanceOf(CostReportError);
    expect(String(unauthorised)).toContain('HTTP 401');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('{"data":[{"cost":{"currency":"USD","amount":-5}}]}', { status: 200 }));
    const malformed = await report.costBetween(new Date(DAY_START), new Date(DAY_START + DAY_MS)).catch((e: unknown) => e);
    expect(malformed).toBeInstanceOf(CostReportError);
    for (const error of [unauthorised, malformed]) expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(ADMIN_KEY);
  });

  it('refuses to page forever when the provider gives no next page', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data: [], has_more: true, next_page: null, data_refreshed_at: null }), { status: 200 }));
    await expect(new AnthropicCostReport({ adminApiKey: ADMIN_KEY }).costBetween(new Date(DAY_START), new Date(DAY_START + DAY_MS)))
      .rejects.toThrow(/no next page/);
  });
});

describe('CostReconciliationService', () => {
  function setup(providerUsd: number, refreshedAt: Date | null = new Date(DAY_START + DAY_MS + 3_600_000)) {
    const db = buildTestDb();
    let clock = DAY_START + 6 * 3_600_000;
    const ledger = new SqliteCostLedger(db, () => clock);
    const book = (atMs: number, usd: number, basis: SpendBasis = 'reported') => { clock = atMs; ledger.record('org-a', 'planner', usd, undefined, basis); };
    const repo = new CostReconciliationRepo(db);
    const log = { info: vi.fn(), warn: vi.fn() };
    const costBetween = vi.fn(async () => ({ costUsd: providerUsd, refreshedAt }));
    const service = new CostReconciliationService({ report: { costBetween }, ledger, repo, log, now: () => NOW });
    return { db, book, repo, log, costBetween, service };
  }

  it('records a match when the ledger agrees within rounding, counting only the reconciled day', async () => {
    const { book, repo, log, costBetween, service } = setup(3.004);
    book(DAY_START - 1, 50);
    book(DAY_START, 1);
    book(DAY_START + DAY_MS - 1, 2);
    book(DAY_START + DAY_MS, 70);

    const entry = await service.reconcileDue();

    expect(costBetween).toHaveBeenCalledWith(new Date(DAY_START), new Date(DAY_START + DAY_MS));
    expect(entry).toMatchObject({ day: '2026-12-09', providerUsd: 3.004, ledgerUsd: 3, ledgerEstimatedUsd: 0, status: 'matched' });
    expect(repo.list(5)).toEqual([entry]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('records and warns on a mismatch beyond tolerance', async () => {
    const { book, log, service } = setup(10);
    book(DAY_START + 1000, 9.5);

    await expect(service.reconcileDue()).resolves.toMatchObject({ status: 'mismatch', ledgerUsd: 9.5, providerUsd: 10 });
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ day: '2026-12-09', deltaUsd: -0.5 }), expect.stringContaining('disagrees'));
  });

  it('matches a bill below the ledger by no more than the estimates of cut-off calls, and keeps their share', async () => {
    const { book, repo, log, service } = setup(2.2);
    book(DAY_START + 1000, 2);
    book(DAY_START + 2000, 1, 'estimated');

    const entry = await service.reconcileDue();

    expect(entry).toMatchObject({ providerUsd: 2.2, ledgerUsd: 3, ledgerEstimatedUsd: 1, status: 'matched' });
    expect(repo.list(1)).toEqual([entry]);
    expect(log.info).toHaveBeenCalledWith(expect.objectContaining({ ledgerEstimatedUsd: 1 }), expect.stringContaining('matches'));
  });

  it('still reports a mismatch when the bill is below what the ledger reported, estimates aside', async () => {
    const { book, log, service } = setup(1.5);
    book(DAY_START + 1000, 2);
    book(DAY_START + 2000, 1, 'estimated');

    await expect(service.reconcileDue()).resolves.toMatchObject({ status: 'mismatch', ledgerUsd: 3, ledgerEstimatedUsd: 1 });
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ ledgerEstimatedUsd: 1, deltaUsd: 1.5 }), expect.stringContaining('disagrees'));
  });

  it('waits while the provider has not refreshed past the end of the day', async () => {
    const { repo, service } = setup(1, new Date(DAY_START + DAY_MS - 60_000));
    await expect(service.reconcileDue()).resolves.toBeNull();
    expect(repo.has('2026-12-09')).toBe(false);
  });

  it('reconciles a day once', async () => {
    const { costBetween, service } = setup(0, null);
    await expect(service.reconcileDue()).resolves.toMatchObject({ status: 'matched', providerUsd: 0, ledgerUsd: 0 });
    await expect(service.reconcileDue()).resolves.toBeNull();
    expect(costBetween).toHaveBeenCalledTimes(1);
  });
});
