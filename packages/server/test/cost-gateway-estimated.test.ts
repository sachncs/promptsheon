import { afterEach, describe, expect, it } from 'vitest';
import { SpendGate, type CostLimitConfig } from '../src/hardening/cost-caps.js';
import { FallbackChain, Gateway, RateLimiter, ResponseCache } from '../src/llm/gateway.js';
import type { LlmRouter, LlmStreamChunk } from '../src/llm/router.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { buildTestDb } from './helpers/db.js';

/**
 * A gateway call whose provider reported no usage is priced from estimated
 * tokens and must be booked with the `estimated` basis, so reconciliation can
 * tell it from reported spend; a call with reported usage stays `reported`.
 */

const MODEL = 'claude-haiku-5-5';
const ORG = 'org-1';
const billed = { actorId: 'u1', organizationId: ORG, capabilityId: 'playground' };
const paidRequest = { prompt: 'hello there, how are you today?', model: MODEL, temperature: 0, provider: 'anthropic' };
const USAGE = { promptTokens: 12, completionTokens: 8 };

type StubRouter = Pick<LlmRouter, 'completeWithEstimateFlag' | 'stream'>;

const openDbs: Array<{ close(): void }> = [];
afterEach(() => { for (const db of openDbs.splice(0)) db.close(); });

function ledger(): SqliteCostLedger {
  const db = buildTestDb();
  openDbs.push(db);
  return new SqliteCostLedger(db);
}

/** Booked spend so far, and its estimated share. */
function booked(costLedger: SqliteCostLedger): { totalUsd: number; estimatedUsd: number } {
  return costLedger.spendBetween(0, Date.now() + 1);
}

/** Builds the gate as production does (with an observer) or bare. */
function gatewayWith(router: StubRouter, costLedger: SqliteCostLedger, observed: boolean): Gateway {
  const caps: CostLimitConfig = { perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger: costLedger };
  const spend = new SpendGate(caps, observed ? { observer: { observe: () => undefined } } : {});
  return new Gateway({
    cache: new ResponseCache(),
    fallback: new FallbackChain([{ provider: 'anthropic', model: MODEL }]),
    rateLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }),
    router,
    spend,
  });
}

function bufferedRouter(usageEstimated: boolean): StubRouter {
  return {
    completeWithEstimateFlag: async () => ({ content: 'an answer', ...USAGE, costUsd: 0.0002, model: MODEL, stopReason: 'end_turn', usageEstimated }),
    async *stream(): AsyncIterable<LlmStreamChunk> { throw new Error('unused'); },
  };
}

function streamingRouter(...chunks: LlmStreamChunk[]): StubRouter {
  return {
    completeWithEstimateFlag: async () => { throw new Error('unused'); },
    async *stream(): AsyncIterable<LlmStreamChunk> { yield* chunks; },
  };
}

async function drain(gateway: Gateway): Promise<void> {
  for await (const chunk of gateway.stream(paidRequest, billed)) void chunk;
}

describe.each([['with an observer, as in production', true], ['without an observer', false]])('gateway spend basis %s', (_name, observed) => {
  it('books a buffered completion without usage as estimated', async () => {
    const costLedger = ledger();
    await gatewayWith(bufferedRouter(true), costLedger, observed).complete(paidRequest, billed);

    expect(booked(costLedger)).toEqual({ totalUsd: 0.0002, estimatedUsd: 0.0002 });
  });

  it('books a buffered completion with usage as reported', async () => {
    const costLedger = ledger();
    await gatewayWith(bufferedRouter(false), costLedger, observed).complete(paidRequest, billed);

    expect(booked(costLedger)).toEqual({ totalUsd: 0.0002, estimatedUsd: 0 });
  });

  it('books a stream that ended without its final chunk as estimated', async () => {
    const costLedger = ledger();
    await drain(gatewayWith(streamingRouter({ text: 'a partial answer the provider billed' }), costLedger, observed));

    const spend = booked(costLedger);
    expect(spend.totalUsd).toBeGreaterThan(0);
    expect(spend.estimatedUsd).toBe(spend.totalUsd);
  });

  it('books a stream whose final chunk carried no usage as estimated', async () => {
    const costLedger = ledger();
    await drain(gatewayWith(streamingRouter({ text: 'an answer' }, { text: '', done: true, stopReason: 'end_turn' }), costLedger, observed));

    const spend = booked(costLedger);
    expect(spend.totalUsd).toBeGreaterThan(0);
    expect(spend.estimatedUsd).toBe(spend.totalUsd);
  });

  it('books a stream whose final chunk carried estimated counts as estimated', async () => {
    // Bedrock's single-chunk stream fills in character estimates and flags them.
    const costLedger = ledger();
    await drain(gatewayWith(streamingRouter({ text: 'an answer', done: true, stopReason: 'end_turn', ...USAGE, usageEstimated: true }), costLedger, observed));

    const spend = booked(costLedger);
    expect(spend.totalUsd).toBeGreaterThan(0);
    expect(spend.estimatedUsd).toBe(spend.totalUsd);
  });

  it('books a stream whose final chunk reported usage as reported', async () => {
    const costLedger = ledger();
    await drain(gatewayWith(streamingRouter({ text: 'an answer' }, { text: '', done: true, stopReason: 'end_turn', ...USAGE }), costLedger, observed));

    const spend = booked(costLedger);
    expect(spend.totalUsd).toBeGreaterThan(0);
    expect(spend.estimatedUsd).toBe(0);
  });
});
