import { describe, it, expect } from 'vitest';
import { HttpTarget, type AuditFrame } from '../src/replication/targets.js';

const TOKEN = 'replica-ingest-token-0123456789abcdef';

interface RecordedCall {
  url: string;
  init: RequestInit | undefined;
}

function stubFetch(response: Response): { fetchImpl: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return response.clone();
  };
  return { fetchImpl, calls };
}

function authorizationOf(call: RecordedCall | undefined): string | null {
  return new Headers(call?.init?.headers).get('authorization');
}

const frame: AuditFrame = {
  rowid: 1,
  previousHash: '',
  entry: {
    id: 'e1', userId: 'u1', action: 'a', resource: 'r', resourceKind: 'r', resourceId: '1',
    details: '{}', timestamp: '2026-01-01T00:00:00.000Z', entryHash: 'h',
  },
};

describe('HttpTarget', () => {
  it('authenticates the resume query with the replication token', async () => {
    const { fetchImpl, calls } = stubFetch(Response.json({ lastRowid: 7, lastHash: 'abc' }));
    const target = new HttpTarget('https://replica.example.com/', TOKEN, fetchImpl);

    expect(await target.lastRowid()).toBe(7);
    expect(calls[0]?.url).toBe('https://replica.example.com/api/audit/replication-state');
    expect(authorizationOf(calls[0])).toBe(`Bearer ${TOKEN}`);
  });

  it('authenticates shipped frames with the replication token', async () => {
    const { fetchImpl, calls } = stubFetch(Response.json({ ok: true, duplicate: false }));
    await new HttpTarget('https://replica.example.com', TOKEN, fetchImpl).ship(frame);

    expect(calls[0]?.url).toBe('https://replica.example.com/api/audit/ingest');
    expect(authorizationOf(calls[0])).toBe(`Bearer ${TOKEN}`);
  });

  it('fails instead of resuming from the start when the replica refuses the resume query', async () => {
    const { fetchImpl } = stubFetch(Response.json({ error: { code: 'UNAUTHORIZED', message: 'no' } }, { status: 401 }));
    await expect(new HttpTarget('https://replica.example.com', TOKEN, fetchImpl).lastRowid())
      .rejects.toThrow('401');
  });

  it('fails on a malformed replication state', async () => {
    const { fetchImpl } = stubFetch(Response.json({ lastRowid: 'seven' }));
    await expect(new HttpTarget('https://replica.example.com', TOKEN, fetchImpl).lastRowid())
      .rejects.toThrow('malformed');
  });
});
