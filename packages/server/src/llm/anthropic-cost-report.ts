import { z } from 'zod';

const ANTHROPIC_API_URL = 'https://api.anthropic.com';
const COST_ENDPOINT = '/v1/organizations/analytics/cost';
/** Beta that serves the Usage and Cost Analytics API. */
const ANALYTICS_BETA = 'analytics-usage-cost-2026-08-24';
const ANTHROPIC_VERSION = '2026-10-21';
/** Largest page the endpoint returns. */
const PAGE_LIMIT = 1000;
/** A day of whole-day totals fits on one page; this only stops a provider that never ends paging. */
const MAX_PAGES = 50;
const DEFAULT_TIMEOUT_MS = 30_000;
const CENTS_PER_DOLLAR = 100;

/** Amounts are decimal strings in cents, e.g. "41280.000000" is $412.80. */
const CentsSchema = z.string().regex(/^\d+(\.\d+)?$/, 'expected a non-negative decimal string');

const CostPageSchema = z.object({
  data: z.array(z.object({ cost: z.object({ currency: z.literal('USD'), amount: CentsSchema }) })),
  has_more: z.boolean(),
  next_page: z.string().min(1).nullable().optional(),
  data_refreshed_at: z.string().datetime({ offset: true }).nullable(),
});

/** What the provider billed for one window. */
export interface ProviderCost {
  costUsd: number;
  /** When the provider's figures were last refreshed; usage after it is missing. Null when it holds no usage for the window. */
  refreshedAt: Date | null;
}

/** Raised when the cost report cannot be read; its message never contains the Admin API key. */
export class CostReportError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CostReportError';
  }
}

/** Options of {@link AnthropicCostReport}. */
export interface AnthropicCostReportOptions {
  adminApiKey: string;
  /** Counts only usage billed to this API key (`apikey_...`). */
  apiKeyId?: string;
  /** Overrides the API origin; tests point it at a local endpoint. */
  baseUrl?: string;
  timeoutMs?: number;
}

/**
 * Reads what Anthropic billed the organization from the Usage and Cost
 * Analytics API (`GET /v1/organizations/analytics/cost`, beta). Requires an
 * Admin API key. Figures lag the usage by up to a day, which callers must
 * allow for through {@link ProviderCost.refreshedAt}.
 */
export class AnthropicCostReport {
  constructor(private readonly options: AnthropicCostReportOptions) {
    if (!options.adminApiKey) throw new Error('an Anthropic Admin API key is required');
  }

  /** Total billed in `[from, to)`, after discounts and before credits, summed over every page. */
  async costBetween(from: Date, to: Date): Promise<ProviderCost> {
    let cents = 0;
    let refreshedAt: Date | null = null;
    let page: string | undefined;
    for (let pages = 0; pages < MAX_PAGES; pages += 1) {
      const body = await this.fetchPage(from, to, page);
      for (const row of body.data) cents += Number(row.cost.amount);
      if (body.data_refreshed_at !== null) refreshedAt = new Date(body.data_refreshed_at);
      if (!body.has_more) return { costUsd: cents / CENTS_PER_DOLLAR, refreshedAt };
      if (!body.next_page) throw new CostReportError('cost report says it has more pages but gives no next page');
      page = body.next_page;
    }
    throw new CostReportError(`cost report did not finish within ${MAX_PAGES} pages`);
  }

  private async fetchPage(from: Date, to: Date, page: string | undefined): Promise<z.infer<typeof CostPageSchema>> {
    const url = new URL(COST_ENDPOINT, this.options.baseUrl ?? ANTHROPIC_API_URL);
    url.searchParams.set('starting_at', from.toISOString());
    url.searchParams.set('ending_at', to.toISOString());
    url.searchParams.set('limit', String(PAGE_LIMIT));
    if (this.options.apiKeyId) url.searchParams.append('api_key_ids[]', this.options.apiKeyId);
    if (page) url.searchParams.set('page', page);
    let response: Response;
    try {
      response = await fetch(url, {
        headers: {
          'x-api-key': this.options.adminApiKey,
          'anthropic-version': ANTHROPIC_VERSION,
          'anthropic-beta': ANALYTICS_BETA,
        },
        signal: AbortSignal.timeout(this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
    } catch (error) {
      throw new CostReportError('cost report request failed', { cause: error });
    }
    if (!response.ok) throw new CostReportError(`cost report answered HTTP ${response.status}`);
    const parsed = CostPageSchema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new CostReportError(`cost report has an unexpected shape: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
    return parsed.data;
  }
}
