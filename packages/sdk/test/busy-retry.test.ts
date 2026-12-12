import { afterEach, describe, expect, it, vi } from 'vitest';
import { PromptsheonClient } from '../src/index.js';

const BASE_URL = 'https://example.test';

/** The 503 the server sends when another process held the database lock. */
function busyResponse(options: { retryAfter?: string; nothingKept?: boolean } = {}): Response {
  const error = { code: 'DATABASE_BUSY', message: 'the database is busy; retry the request shortly', ...(options.nothingKept === undefined ? {} : { nothingKept: options.nothingKept }) };
  return new Response(JSON.stringify({ error }), { status: 503, headers: { 'retry-after': options.retryAfter ?? '1' } });
}

function ok(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

/** Answers each call with the next response in `responses`, recording when it was called. */
function scriptedFetch(responses: Array<() => Response>): { fetch: typeof fetch; calledAt: number[] } {
  const calledAt: number[] = [];
  const fetchStub = vi.fn(async () => {
    calledAt.push(Date.now());
    const next = responses.shift();
    if (!next) throw new Error('no more scripted responses');
    return next();
  });
  return { fetch: fetchStub as unknown as typeof fetch, calledAt };
}

const JOB = { id: 'job-1', state: 'queued' };

describe('PromptsheonClient on a busy database', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('sends a GET again after the Retry-After the server gave, and returns the answer', async () => {
    vi.useFakeTimers();
    const script = scriptedFetch([() => busyResponse({ retryAfter: '2' }), () => ok(JOB)]);
    vi.stubGlobal('fetch', script.fetch);
    const result = new PromptsheonClient({ baseUrl: BASE_URL }).getExecution('ws-1', 'job-1');
    await vi.advanceTimersByTimeAsync(1_999);
    expect(script.calledAt).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual(JOB);
    expect(script.calledAt[1]! - script.calledAt[0]!).toBe(2_000);
  });

  it('gives up after the bounded number of retries and reports the refusal', async () => {
    vi.useFakeTimers();
    const script = scriptedFetch(Array.from({ length: 10 }, () => () => busyResponse()));
    vi.stubGlobal('fetch', script.fetch);
    const result = new PromptsheonClient({ baseUrl: BASE_URL }).getExecutionMetrics();
    const settled = expect(result).rejects.toThrow(/GET \/execution-jobs\/metrics -> 503: .*DATABASE_BUSY/);
    await vi.advanceTimersByTimeAsync(10_000);
    await settled;
    expect(script.calledAt).toHaveLength(4);
  });

  it('does not send a POST again when the server may have kept part of it', async () => {
    vi.useFakeTimers();
    const script = scriptedFetch([() => busyResponse({ nothingKept: false }), () => ok({})]);
    vi.stubGlobal('fetch', script.fetch);
    await expect(new PromptsheonClient({ baseUrl: BASE_URL }).cancelExecution('ws-1', 'job-1')).rejects.toThrow(/-> 503/);
    expect(script.calledAt).toHaveLength(1);
  });

  it('sends a POST again when the server says it kept nothing', async () => {
    vi.useFakeTimers();
    const script = scriptedFetch([() => busyResponse({ nothingKept: true }), () => ok(JOB)]);
    vi.stubGlobal('fetch', script.fetch);
    const result = new PromptsheonClient({ baseUrl: BASE_URL }).cancelExecution('ws-1', 'job-1');
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toEqual(JOB);
    expect(script.calledAt).toHaveLength(2);
  });

  it('sends an enqueue again whatever was kept, since its idempotency key makes a repeat harmless', async () => {
    vi.useFakeTimers();
    const script = scriptedFetch([() => busyResponse({ nothingKept: false }), () => ok(JOB)]);
    vi.stubGlobal('fetch', script.fetch);
    const result = new PromptsheonClient({ baseUrl: BASE_URL }).enqueueExecution({ workspaceId: 'ws-1', agentHash: 'a'.repeat(64), inputs: {}, idempotencyKey: 'key-1' });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toEqual(JOB);
    expect(script.calledAt).toHaveLength(2);
  });

  it('never retries another 503', async () => {
    const script = scriptedFetch([
      () => new Response(JSON.stringify({ error: { code: 'SERVER_STOPPING', message: 'restarting' } }), { status: 503, headers: { 'retry-after': '1' } }),
    ]);
    vi.stubGlobal('fetch', script.fetch);
    await expect(new PromptsheonClient({ baseUrl: BASE_URL }).getExecutionMetrics()).rejects.toThrow(/SERVER_STOPPING/);
    expect(script.calledAt).toHaveLength(1);
  });
});
