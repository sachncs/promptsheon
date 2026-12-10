/**
 * Records the HTTP cassettes in `test/cassettes` from the live Anthropic API:
 * `pnpm eval:cassettes`. Each call is admitted by the spend ledger first and
 * booked with its real usage afterwards; four short Haiku calls cost well
 * under a cent. Re-record only when the provider's wire format or the
 * router's request intentionally changes, and review the diff.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LlmRouter, type LlmCompleteRequest } from '../src/llm/router.js';
import type { LlmStreamChunk } from '../src/llm/completion-types.js';
import { serializeCassette, type Cassette } from './cassette.js';
import { readApiKey } from './credentials.js';
import { SpendLedger } from './ledger.js';

const MODEL_ID = 'claude-haiku-5-5';
const EVALS_DIR = fileURLToPath(new URL('.', import.meta.url));
const CASSETTE_DIR = join(EVALS_DIR, '..', 'test', 'cassettes');

interface CassetteCase {
  name: string;
  stream: boolean;
  prompt: string;
  maxTokens: number;
}

const CASES: readonly CassetteCase[] = [
  { name: 'anthropic-complete', stream: false, prompt: 'Reply with exactly the word: pong', maxTokens: 16 },
  { name: 'anthropic-complete-truncated', stream: false, prompt: 'Count from 1 to 50, separated by spaces.', maxTokens: 5 },
  { name: 'anthropic-stream', stream: true, prompt: 'Reply with exactly the words: ping pong', maxTokens: 16 },
  { name: 'anthropic-stream-truncated', stream: true, prompt: 'Count from 1 to 50, separated by spaces.', maxTokens: 5 },
];

interface Exchange {
  request: Cassette['request'];
  response: Cassette['response'];
}

/** Wraps the real fetch to keep the request body and the raw response body; headers are dropped. */
function capturingFetch(realFetch: typeof fetch, sink: (exchange: Exchange) => void): typeof fetch {
  return async (input, init) => {
    const response = await realFetch(input, init);
    const body = await response.text();
    const url = new URL(input instanceof Request ? input.url : String(input));
    sink({
      request: {
        method: init?.method ?? 'GET',
        path: url.pathname,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      },
      response: { status: response.status, contentType: response.headers.get('content-type') ?? '', body },
    });
    return new Response(body, { status: response.status, headers: response.headers });
  };
}

/** Runs one case and returns the usage it was billed for. */
async function runCase(router: LlmRouter, request: LlmCompleteRequest, stream: boolean): Promise<{ inputTokens: number; outputTokens: number }> {
  if (stream) {
    let last: LlmStreamChunk | undefined;
    for await (const chunk of router.stream(request)) last = chunk;
    return { inputTokens: last?.promptTokens ?? 0, outputTokens: last?.completionTokens ?? 0 };
  }
  // The router returns a truncated answer with its stop reason; callers decide it is unusable.
  const result = await router.complete(request);
  return { inputTokens: result.promptTokens, outputTokens: result.completionTokens };
}

async function main(): Promise<void> {
  const apiKey = readApiKey();
  const ledger = new SpendLedger(join(EVALS_DIR, '.ledger.json'));
  const router = new LlmRouter(undefined, undefined, undefined, { retry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 } });
  const realFetch = globalThis.fetch;
  mkdirSync(CASSETTE_DIR, { recursive: true });
  try {
    for (const testCase of CASES) {
      let exchange: Exchange | undefined;
      globalThis.fetch = capturingFetch(realFetch, (captured) => { exchange = captured; });
      const reservation = ledger.reserve(MODEL_ID, testCase.prompt.length, testCase.maxTokens);
      const request: LlmCompleteRequest = {
        provider: 'anthropic',
        model: MODEL_ID,
        prompt: testCase.prompt,
        temperature: 0,
        maxTokens: testCase.maxTokens,
        apiKey,
      };
      let usage: { inputTokens: number; outputTokens: number };
      try {
        usage = await runCase(router, request, testCase.stream);
      } catch (error) {
        ledger.release(reservation);
        throw error;
      }
      ledger.settle(reservation, `cassette:${testCase.name}`, MODEL_ID, usage);
      if (!exchange) throw new Error(`${testCase.name}: no HTTP exchange was captured`);
      const cassette: Cassette = { name: testCase.name, recordedAt: new Date().toISOString(), modelId: MODEL_ID, ...exchange };
      writeFileSync(join(CASSETTE_DIR, `${testCase.name}.json`), serializeCassette(cassette, [apiKey]));
      console.log(`${testCase.name}: ${usage.inputTokens} in / ${usage.outputTokens} out`);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  console.log(`ledger total: $${ledger.spentUsd.toFixed(4)}`);
}

await main();
