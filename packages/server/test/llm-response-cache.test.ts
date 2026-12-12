import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { applyMigrations, type MigrationSql } from '@promptsheon/shared';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ResponseCache } from '../src/llm/gateway.js';
import { LlmResponseCacheRepo } from '../src/repos/llm-response-cache.js';

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'shared', 'db', 'migrations');
const migrations: MigrationSql[] = readdirSync(migrationsDir)
  .filter((file) => file.endsWith('.up.sql'))
  .map((file) => ({ version: Number.parseInt(file.split('_')[0] ?? '0', 10), name: file, up: readFileSync(join(migrationsDir, file), 'utf8') }))
  .sort((left, right) => left.version - right.version);

describe('persistent LLM response cache', () => {
  it('restores responses across cache instances without persisting prompt text', () => {
    const db = new Database(':memory:');
    applyMigrations(db, migrations);
    const store = new LlmResponseCacheRepo(db);
    const request = { prompt: 'private user input', model: 'claude-haiku-5-5', temperature: 0.2, provider: 'anthropic' };
    const first = new ResponseCache(4, store);
    first.set({ ...request, content: 'deterministic answer', promptTokens: 4, completionTokens: 3, costUsd: 0, model: 'claude-haiku-5-5', provider: 'anthropic' });

    const second = new ResponseCache(4, store);
    const restored = second.get(request);
    expect(restored?.content).toBe('deterministic answer');
    expect(restored?.prompt).toBe('');
    expect(second.size()).toBe(1);
    expect(second.metrics()).toEqual({ hits: 1, misses: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM llm_response_cache').get()).toEqual({ count: 1 });
    db.close();
  });

  it('keeps only the origin and path of a custom endpoint, never its query or fragment, and still answers its lookup', () => {
    const db = new Database(':memory:');
    applyMigrations(db, migrations);
    const store = new LlmResponseCacheRepo(db);
    const request = { prompt: 'p', model: 'm', temperature: 0, provider: 'custom', baseUrl: 'https://llm.example.test/openai/chat?api-version=2024-10-21&api-key=sk-in-the-query#k=frag' };
    new ResponseCache(4, store).set({ ...request, content: 'answer', promptTokens: 1, completionTokens: 1, costUsd: 0 });

    expect(db.prepare('SELECT base_url FROM llm_response_cache').get()).toEqual({ base_url: 'https://llm.example.test/openai/chat' });
    expect(JSON.stringify(db.prepare('SELECT * FROM llm_response_cache').all())).not.toContain('sk-in-the-query');
    expect(new ResponseCache(4, store).get(request)?.content).toBe('answer');
    db.close();
  });

  it('has migration 121 cut the query and fragment from endpoints cached before', () => {
    const db = new Database(':memory:');
    applyMigrations(db, migrations.filter((migration) => migration.version < 121));
    const insert = db.prepare("INSERT INTO llm_response_cache (cache_hash, model, temperature, provider, base_url, content, prompt_tokens, completion_tokens, cost_usd, created_at) VALUES (?, 'm', 0, 'custom', ?, 'a', 1, 1, 0, '2026-12-13T00:00:00.000Z')");
    insert.run('query', 'https://llm.example.test/v1?api-key=sk-in-the-query');
    insert.run('fragment', 'https://llm.example.test/v1#sk-in-the-query');
    insert.run('plain', 'https://llm.example.test/v1');
    insert.run('none', null);

    applyMigrations(db, migrations);

    expect(db.prepare('SELECT cache_hash, base_url FROM llm_response_cache ORDER BY cache_hash').all()).toEqual([
      { cache_hash: 'fragment', base_url: 'https://llm.example.test/v1' },
      { cache_hash: 'none', base_url: null },
      { cache_hash: 'plain', base_url: 'https://llm.example.test/v1' },
      { cache_hash: 'query', base_url: 'https://llm.example.test/v1' },
    ]);
    db.close();
  });

  it('trims the persistent tier to the configured bound', () => {
    const db = new Database(':memory:');
    applyMigrations(db, migrations);
    const store = new LlmResponseCacheRepo(db);
    const cache = new ResponseCache(2, store);
    for (const prompt of ['one', 'two', 'three']) {
      cache.set({ prompt, model: 'claude-haiku-5-5', temperature: 0, provider: 'anthropic', content: prompt, promptTokens: 1, completionTokens: 1, costUsd: 0 });
    }
    expect(db.prepare('SELECT COUNT(*) AS count FROM llm_response_cache').get()).toEqual({ count: 2 });
    db.close();
  });

  it('expires stale entries from memory and persistent storage', async () => {
    const db = new Database(':memory:');
    applyMigrations(db, migrations);
    const store = new LlmResponseCacheRepo(db);
    const cache = new ResponseCache(2, store, 1);
    const request = { prompt: 'expires', model: 'claude-haiku-5-5', temperature: 0, provider: 'anthropic' };
    cache.set({ ...request, content: 'old', promptTokens: 1, completionTokens: 1, costUsd: 0, model: 'claude-haiku-5-5', provider: 'anthropic' });
    await new Promise((resolve) => setTimeout(resolve, 3));
    expect(cache.get(request)).toBeNull();
    expect(db.prepare('SELECT COUNT(*) AS count FROM llm_response_cache').get()).toEqual({ count: 0 });
    db.close();
  });

  it('clears both memory and persistent cache tiers', () => {
    const db = new Database(':memory:');
    applyMigrations(db, migrations);
    const store = new LlmResponseCacheRepo(db);
    const cache = new ResponseCache(2, store);
    const request = { prompt: 'clear-me', model: 'claude-haiku-5-5', temperature: 0, provider: 'anthropic' };
    cache.set({ ...request, content: 'answer', promptTokens: 1, completionTokens: 1, costUsd: 0, model: 'claude-haiku-5-5', provider: 'anthropic' });
    cache.clear();
    expect(cache.get(request)).toBeNull();
    expect(db.prepare('SELECT COUNT(*) AS count FROM llm_response_cache').get()).toEqual({ count: 0 });
    db.close();
  });

  it('tracks cache misses and hits', () => {
    const cache = new ResponseCache();
    const request = { prompt: 'metrics', model: 'claude-haiku-5-5', temperature: 0, provider: 'anthropic' };
    expect(cache.get(request)).toBeNull();
    cache.set({ ...request, content: 'answer', promptTokens: 1, completionTokens: 1, costUsd: 0, model: 'claude-haiku-5-5', provider: 'anthropic' });
    expect(cache.get(request)?.content).toBe('answer');
    expect(cache.metrics()).toEqual({ hits: 1, misses: 1 });
  });
});
