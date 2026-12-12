import type Database from 'better-sqlite3';

/** A cached completion with the request fields that identify it and its token and cost accounting. */
export interface PersistedLlmResponse {
  hash: string;
  prompt: string;
  model: string;
  temperature: number;
  provider: string;
  baseUrl?: string;
  content: string;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  createdAt: string;
}

interface CacheRow {
  cache_hash: string;
  model: string;
  temperature: number;
  provider: string;
  base_url: string | null;
  content: string;
  prompt_tokens: number;
  completion_tokens: number;
  cost_usd: number;
  created_at: string;
}

function toResponse(row: CacheRow): PersistedLlmResponse {
  return {
    hash: row.cache_hash,
    prompt: '',
    model: row.model,
    temperature: row.temperature,
    provider: row.provider,
    ...(row.base_url === null ? {} : { baseUrl: row.base_url }),
    content: row.content,
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    costUsd: row.cost_usd,
    createdAt: row.created_at,
  };
}

/**
 * The origin and path of an endpoint `baseUrl`, as the cache keeps it: a
 * query, fragment or user info may carry a caller's key (`?api-key=`), and
 * the full URL is already part of the entry's hash. Null when it is not a URL.
 */
function storedBaseUrl(baseUrl: string | undefined): string | null {
  if (baseUrl === undefined || !URL.canParse(baseUrl)) return null;
  const url = new URL(baseUrl);
  return `${url.origin}${url.pathname}`;
}

/** SQLite persistence tier for the gateway's content-addressed response cache. */
export class LlmResponseCacheRepo {
  constructor(private readonly db: Database.Database) {}

  get(hash: string): PersistedLlmResponse | null {
    const row = this.db.prepare('SELECT * FROM llm_response_cache WHERE cache_hash = ?').get(hash) as CacheRow | undefined;
    return row ? toResponse(row) : null;
  }

  set(entry: PersistedLlmResponse): void {
    this.db.prepare(`
      INSERT INTO llm_response_cache
        (cache_hash, model, temperature, provider, base_url, content, prompt_tokens,
         completion_tokens, cost_usd, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(cache_hash) DO UPDATE SET
        model = excluded.model,
        temperature = excluded.temperature,
        provider = excluded.provider,
        base_url = excluded.base_url,
        content = excluded.content,
        prompt_tokens = excluded.prompt_tokens,
        completion_tokens = excluded.completion_tokens,
        cost_usd = excluded.cost_usd,
        created_at = excluded.created_at
    `).run(entry.hash, entry.model, entry.temperature, entry.provider, storedBaseUrl(entry.baseUrl), entry.content, entry.promptTokens, entry.completionTokens, entry.costUsd, entry.createdAt);
  }

  delete(hash: string): void {
    this.db.prepare('DELETE FROM llm_response_cache WHERE cache_hash = ?').run(hash);
  }

  clear(): void {
    this.db.prepare('DELETE FROM llm_response_cache').run();
  }

  size(): number {
    return (this.db.prepare('SELECT COUNT(*) AS count FROM llm_response_cache').get() as { count: number }).count;
  }

  trim(maxEntries: number): void {
    this.db.prepare(`
      DELETE FROM llm_response_cache
      WHERE cache_hash NOT IN (
        SELECT cache_hash FROM llm_response_cache ORDER BY created_at DESC LIMIT ?
      )
    `).run(maxEntries);
  }
}
