// Proves the API client's database-busy retry against a scripted axios adapter, with no network.
// Run with `pnpm test:unit` (Node strips the types from busy-retry.ts).

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import axios from 'axios';
import { arrayBufferDownload, decodeDownloadErrorBody, retryWhenDatabaseBusy } from './busy-retry.ts';

/** Lets pending promise callbacks and I/O run; setImmediate is not faked. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

function busy(nothingKept, retryAfter = '1') {
  const error = { code: 'DATABASE_BUSY', message: 'the database is busy; retry the request shortly' };
  if (nothingKept !== undefined) error.nothingKept = nothingKept;
  return { status: 503, data: { error }, headers: { 'retry-after': retryAfter } };
}

/** An axios client answering each request with the next scripted response, wired as api.ts wires it. */
function scriptedClient(responses) {
  const sentAt = [];
  const client = axios.create({
    adapter: async (config) => {
      sentAt.push(Date.now());
      const next = responses.shift() ?? { status: 500, data: {}, headers: {} };
      const response = { ...next, statusText: '', config, request: {} };
      if (next.status >= 400) throw new axios.AxiosError('refused', 'ERR_BAD_RESPONSE', config, {}, response);
      return response;
    },
  });
  client.interceptors.response.use((res) => res, (err) => retryWhenDatabaseBusy(client, err) ?? Promise.reject(err));
  return { client, sentAt };
}

async function advance(ms) {
  await settle();
  mock.timers.tick(ms);
  await settle();
}

describe('retryWhenDatabaseBusy', () => {
  beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 }));
  afterEach(() => mock.timers.reset());

  it('sends a GET again after the Retry-After the server gave', async () => {
    const { client, sentAt } = scriptedClient([busy(undefined, '2'), { status: 200, data: { ok: true }, headers: {} }]);
    const result = client.get('/workspaces');
    await advance(1_999);
    assert.equal(sentAt.length, 1);
    await advance(1);
    assert.deepEqual((await result).data, { ok: true });
    assert.deepEqual(sentAt, [0, 2_000]);
  });

  it('gives up after the bounded number of retries and passes the refusal on', async () => {
    const { client, sentAt } = scriptedClient(Array.from({ length: 10 }, () => busy()));
    const result = client.get('/workspaces');
    const outcome = assert.rejects(result, (err) => err.response?.status === 503);
    for (let i = 0; i < 5; i++) await advance(1_000);
    await outcome;
    assert.equal(sentAt.length, 4);
  });

  it('does not send a POST again unless the server says it kept nothing', async () => {
    const refusedAgain = scriptedClient([busy(false), { status: 200, data: {}, headers: {} }]);
    await assert.rejects(refusedAgain.client.post('/runs', { a: 1 }), (err) => err.response?.status === 503);
    assert.equal(refusedAgain.sentAt.length, 1);

    const keptNothing = scriptedClient([busy(true), { status: 201, data: { id: 'run-1' }, headers: {} }]);
    const result = keptNothing.client.post('/runs', { a: 1 });
    await advance(1_000);
    assert.deepEqual((await result).data, { id: 'run-1' });
    assert.equal(keptNothing.sentAt.length, 2);
  });

  it('stops waiting when the request is cancelled', async () => {
    const { client, sentAt } = scriptedClient([busy(), { status: 200, data: {}, headers: {} }]);
    const controller = new AbortController();
    const result = client.get('/workspaces', { signal: controller.signal });
    await settle();
    controller.abort(new Error('query cancelled'));
    await assert.rejects(result, /query cancelled/);
    assert.equal(sentAt.length, 1);
  });

  it('never retries another 503', async () => {
    const stopping = { status: 503, data: { error: { code: 'SERVER_STOPPING', message: 'restarting' } }, headers: { 'retry-after': '1' } };
    const { client, sentAt } = scriptedClient([stopping]);
    await assert.rejects(client.get('/workspaces'));
    assert.equal(sentAt.length, 1);
  });
});

/** `text` as the bytes an arraybuffer download receives. */
function bytesOf(text) {
  return new TextEncoder().encode(text).buffer;
}

/** A database-busy refusal as a download receives it: the JSON envelope as raw bytes. */
function busyBytes() {
  const refusal = busy();
  return { ...refusal, data: bytesOf(JSON.stringify(refusal.data)) };
}

describe('downloads on a busy database', () => {
  beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 }));
  afterEach(() => mock.timers.reset());

  it('sends a download GET again and returns the export bytes unchanged', async () => {
    const exported = bytesOf('{"items":[]}');
    const { client, sentAt } = scriptedClient([busyBytes(), { status: 200, data: exported, headers: {} }]);
    const result = client.get('/evidence/export', arrayBufferDownload);
    await advance(1_000);
    const response = await result;
    assert.equal(response.data, exported);
    assert.deepEqual(sentAt, [0, 1_000]);
  });

  it('passes the refusal envelope on once the retries are spent', async () => {
    const { client, sentAt } = scriptedClient(Array.from({ length: 10 }, () => busyBytes()));
    const outcome = assert.rejects(client.get('/audit/report', arrayBufferDownload), (err) => err.response?.data?.error?.code === 'DATABASE_BUSY');
    for (let i = 0; i < 5; i++) await advance(1_000);
    await outcome;
    assert.equal(sentAt.length, 4);
  });
});

describe('decodeDownloadErrorBody', () => {
  it('keeps a successful body as the bytes it came as', () => {
    const body = bytesOf('{"a":1}');
    assert.equal(decodeDownloadErrorBody(body, {}, 200), body);
  });

  it('parses an error body from an ArrayBuffer or a byte view', () => {
    assert.deepEqual(decodeDownloadErrorBody(bytesOf('{"error":{"code":"X"}}'), {}, 503), { error: { code: 'X' } });
    const view = new Uint8Array([0, ...new TextEncoder().encode('{"ok":false}')]).subarray(1);
    assert.deepEqual(decodeDownloadErrorBody(view, {}, 500), { ok: false });
  });

  it('leaves an error body that is not JSON as it came', () => {
    const body = bytesOf('<html>bad gateway</html>');
    assert.equal(decodeDownloadErrorBody(body, {}, 502), body);
  });
});
