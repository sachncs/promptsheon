import type Database from 'better-sqlite3';
import type { CostLedger, PromptTokenUsage, SpendBasis } from '../hardening/cost-caps.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Rows older than this can never affect a daily cap and are removed on write. */
const RETENTION_MS = 7 * DAY_MS;

interface SpendRow {
  total: number;
}

interface WindowSpendRow {
  total: number;
  estimated: number;
}

/** Spend booked over a window, and how much of it was estimated. */
export interface WindowSpend {
  totalUsd: number;
  /**
   * The part of `totalUsd` booked as the reservations of calls a cancel or
   * time limit cut off: an upper bound on what those calls can have been
   * billed, so the provider's bill may be lower by up to this much.
   */
  estimatedUsd: number;
}

/** How the prompt cache served one capability's calls over a window. */
export interface CapabilityCacheUsage {
  capabilityId: string;
  /** Calls booked with a token split; spend booked without usage is not counted. */
  calls: number;
  promptTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Share of prompt tokens read from the cache, 0 to 1; 0 when no prompt tokens were booked. */
  hitRate: number;
}

interface CacheUsageRow {
  capability_id: string;
  calls: number;
  prompt_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
}

/** One call's spend as {@link SqliteCostLedger.record} books it. */
interface BookedCall {
  orgId: string;
  capabilityId: string;
  costUsd: number;
  /** Booking time, epoch milliseconds. */
  now: number;
  prompt: PromptTokenUsage | undefined;
  estimated: boolean;
}

/** UTC calendar day (`YYYY-MM-DD`) of an epoch-millisecond instant. */
function utcDay(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

/**
 * SQLite-backed {@link CostLedger}. Spend is persisted so a process restart
 * cannot reset a rolling 24-hour cap.
 *
 * Every booked call is also added to its day's row in
 * `capability_cost_rollups`, in the same transaction, so the daily rollups
 * that Cost & analytics and the budget forecast read always agree with the
 * ledger the caps and spend alerts read. The ledger keeps a call for seven
 * days; the rollup keeps the day.
 */
export class SqliteCostLedger implements CostLedger {
  private readonly insert: Database.Statement<[string, string, number, number, number | null, number | null, number | null, number]>;
  private readonly rollUp: Database.Statement<[string, string, string, number]>;
  private readonly book: (call: BookedCall) => void;
  private readonly cacheByCapability: Database.Statement<[string, number], CacheUsageRow>;
  private readonly prune: Database.Statement<[number]>;
  private readonly sumOrg: Database.Statement<[string, number], SpendRow>;
  private readonly sumCapability: Database.Statement<[string, string, number], SpendRow>;
  private readonly sumWindow: Database.Statement<[number, number], WindowSpendRow>;

  /** @param now Clock in epoch milliseconds; injectable for deterministic tests. */
  constructor(db: Database.Database, private readonly now: () => number = Date.now) {
    this.insert = db.prepare(`INSERT INTO cost_ledger (org_id, capability_id, cost_usd, recorded_at, prompt_tokens, cache_read_tokens, cache_write_tokens, estimated)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    this.cacheByCapability = db.prepare(`SELECT capability_id, COUNT(*) AS calls, SUM(prompt_tokens) AS prompt_tokens,
        SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens
      FROM cost_ledger WHERE org_id = ? AND recorded_at > ? AND prompt_tokens IS NOT NULL
      GROUP BY capability_id ORDER BY prompt_tokens DESC, capability_id`);
    this.rollUp = db.prepare(`INSERT INTO capability_cost_rollups (org_id, capability_id, day, cost_usd, calls) VALUES (?, ?, ?, ?, 1)
      ON CONFLICT (org_id, capability_id, day) DO UPDATE SET cost_usd = cost_usd + excluded.cost_usd, calls = calls + 1`);
    this.prune = db.prepare('DELETE FROM cost_ledger WHERE recorded_at <= ?');
    this.sumOrg = db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM cost_ledger WHERE org_id = ? AND recorded_at > ?');
    this.sumCapability = db.prepare(
      'SELECT COALESCE(SUM(cost_usd), 0) AS total FROM cost_ledger WHERE org_id = ? AND capability_id = ? AND recorded_at > ?',
    );

    this.sumWindow = db.prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS total, COALESCE(SUM(CASE WHEN estimated = 1 THEN cost_usd ELSE 0 END), 0) AS estimated
      FROM cost_ledger WHERE recorded_at >= ? AND recorded_at < ?`);
    this.book = db.transaction(({ orgId, capabilityId, costUsd, now, prompt, estimated }: BookedCall) => {
      this.prune.run(now - RETENTION_MS);
      this.insert.run(orgId, capabilityId, costUsd, now, prompt?.promptTokens ?? null, prompt?.cacheReadTokens ?? null, prompt?.cacheWriteTokens ?? null, estimated ? 1 : 0);
      this.rollUp.run(orgId, capabilityId, utcDay(now), costUsd);
    });
  }

  /**
   * Spend booked by every organization in `[fromMs, toMs)`, and the estimated
   * part of it, for comparing the install's total with what the provider
   * billed. Rows are kept for seven days, so older windows read as zero.
   */
  spendBetween(fromMs: number, toMs: number): WindowSpend {
    const row = this.sumWindow.get(fromMs, toMs);
    return { totalUsd: row?.total ?? 0, estimatedUsd: row?.estimated ?? 0 };
  }

  record(orgId: string, capabilityId: string, costUsd: number, prompt?: PromptTokenUsage, basis: SpendBasis = 'reported'): void {
    if (!Number.isFinite(costUsd) || costUsd < 0) throw new Error(`cost must be a finite non-negative number, got ${costUsd}`);
    if (prompt && !isTokenSplit(prompt)) throw new Error(`prompt tokens must be non-negative integers with cached tokens within the prompt, got ${JSON.stringify(prompt)}`);
    this.book({ orgId, capabilityId, costUsd, now: this.now(), prompt, estimated: basis === 'estimated' });
  }

  /**
   * How the prompt cache served each of the organization's capabilities over
   * the last `windowMs` (at most the seven days rows are kept), busiest first.
   */
  cacheUsage(orgId: string, windowMs: number): CapabilityCacheUsage[] {
    return this.cacheByCapability.all(orgId, this.now() - Math.min(windowMs, RETENTION_MS)).map((row) => ({
      capabilityId: row.capability_id,
      calls: row.calls,
      promptTokens: row.prompt_tokens,
      cacheReadTokens: row.cache_read_tokens,
      cacheWriteTokens: row.cache_write_tokens,
      hitRate: row.prompt_tokens > 0 ? row.cache_read_tokens / row.prompt_tokens : 0,
    }));
  }

  todayUsed(orgId: string, capabilityId?: string): number {
    const since = this.now() - DAY_MS;
    const row = capabilityId === undefined
      ? this.sumOrg.get(orgId, since)
      : this.sumCapability.get(orgId, capabilityId, since);
    return row?.total ?? 0;
  }
}

function isTokenSplit(prompt: PromptTokenUsage): boolean {
  const counts = [prompt.promptTokens, prompt.cacheReadTokens, prompt.cacheWriteTokens];
  return counts.every((count) => Number.isInteger(count) && count >= 0)
    && prompt.cacheReadTokens + prompt.cacheWriteTokens <= prompt.promptTokens;
}
