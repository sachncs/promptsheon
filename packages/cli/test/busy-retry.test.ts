import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executionSubmitCommand } from '../src/commands.js';
import { ApiError } from '../src/errors.js';
import { makeClient } from '../src/output.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The 503 the server sends when another process held the database lock. */
function busyResponse(options: { retryAfter?: string; nothingKept?: boolean } = {}): Response {
  const error = { code: 'DATABASE_BUSY', message: 'the database is busy; retry the request shortly', ...(options.nothingKept === undefined ? {} : { nothingKept: options.nothingKept }) };
  return new Response(JSON.stringify({ error }), { status: 503, headers: { 'retry-after': options.retryAfter ?? '1' } });
}

/** Answers each call with the next response in `responses`, recording when it was called. */
function scriptedFetch(responses: Array<() => Response>): { calledAt: number[] } {
  const calledAt: number[] = [];
  vi.stubGlobal('fetch', vi.fn(async () => {
    calledAt.push(Date.now());
    const next = responses.shift();
    if (!next) throw new Error('no more scripted responses');
    return next();
  }));
  return { calledAt };
}

describe('the CLI client on a busy database', () => {
  beforeEach(() => {
    // Only the retry wait is faked: reading the input file still needs real I/O callbacks.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.stubEnv('PROMPTSHEON_API_URL', 'https://example.test');
    vi.stubEnv('PROMPTSHEON_WORKSPACE_ID', 'ws-1');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('sends a GET again after the server\'s Retry-After and prints the answer', async () => {
    const script = scriptedFetch([() => busyResponse({ retryAfter: '2' }), () => new Response('{"ok":true}', { status: 200 })]);
    const result = makeClient().get('/execution-jobs/metrics');
    await vi.advanceTimersByTimeAsync(1_999);
    expect(script.calledAt).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual({ ok: true });
  });

  it('gives up after the bounded number of retries with the API error exit code', async () => {
    const script = scriptedFetch(Array.from({ length: 10 }, () => () => busyResponse()));
    const result = makeClient().get('/execution-jobs/metrics');
    const settled = expect(result).rejects.toBeInstanceOf(ApiError);
    await vi.advanceTimersByTimeAsync(10_000);
    await settled;
    expect(script.calledAt).toHaveLength(4);
  });

  it('sends a download again and returns its bytes and signature headers unchanged', async () => {
    const exported = Buffer.from('{"items":[]}\n');
    const script = scriptedFetch([() => busyResponse(), () => new Response(exported, { status: 200, headers: { 'x-promptsheon-signature': 'c2ln' } })]);
    const result = makeClient().getRaw('/evidence/export?limit=500');
    await vi.advanceTimersByTimeAsync(1_000);
    const response = await result;
    expect(response.body.equals(exported)).toBe(true);
    expect(response.headers.get('x-promptsheon-signature')).toBe('c2ln');
    expect(script.calledAt).toHaveLength(2);
  });

  it('does not send a POST again when the server may have kept part of it', async () => {
    const script = scriptedFetch([() => busyResponse({ nothingKept: false }), () => new Response('{}', { status: 200 })]);
    await expect(makeClient().post('/workspaces/ws-1/execution-jobs/job-1/cancel', {})).rejects.toMatchObject({ status: 503 });
    expect(script.calledAt).toHaveLength(1);
  });

  it('sends a POST again when the server says it kept nothing', async () => {
    const script = scriptedFetch([() => busyResponse({ nothingKept: true }), () => new Response('{"state":"cancelled"}', { status: 200 })]);
    const result = makeClient().post('/workspaces/ws-1/execution-jobs/job-1/cancel', {});
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toEqual({ state: 'cancelled' });
    expect(script.calledAt).toHaveLength(2);
  });

  it('sends an execution submit again whatever was kept, since its idempotency key makes a repeat harmless', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cli-busy-'));
    try {
      const inputFile = join(dir, 'input.json');
      await writeFile(inputFile, '{"question":"hi"}');
      const script = scriptedFetch([() => busyResponse({ nothingKept: false }), () => new Response('{"id":"job-1"}', { status: 200 })]);
      const result = executionSubmitCommand(makeClient(), 'a'.repeat(64), inputFile, 'key-1', { dryRun: false });
      while (script.calledAt.length === 0) await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(result).resolves.toEqual({ id: 'job-1' });
      expect(script.calledAt).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
