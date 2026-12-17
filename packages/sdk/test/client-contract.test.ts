import { afterEach, describe, expect, it, vi } from 'vitest';
import { PromptsheonClient } from '../src/index.js';

describe('PromptsheonClient agent specification contracts', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('encodes workspace and list query parameters', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe('https://example.test/api/workspaces/work%20space/agent-specifications?page=2&pageSize=10&status=published');
      return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await new PromptsheonClient({ baseUrl: 'https://example.test' }).listAgentSpecifications('work space', {
      page: 2,
      pageSize: 10,
      status: 'published',
    });
    expect(result).toEqual({ items: [], total: 0 });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('models lineage as metadata without requiring a specification payload', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ items: [{
      hash: 'a'.repeat(64),
      workspaceId: 'ws-1',
      schemaVersion: '1.0',
      parentHash: null,
      author: 'test',
      changeReason: 'initial',
      status: 'draft',
      createdAt: '2026-01-01T00:00:00.000Z',
      publishedAt: null,
    }] }), { status: 200 })));

    const result = await new PromptsheonClient({ baseUrl: 'https://example.test' }).listAgentSpecificationLineage('ws-1', 'a'.repeat(64));
    expect(result.items[0]).not.toHaveProperty('specification');
  });

  it('encodes evidence filters and trace identifiers', async () => {
    const client = new PromptsheonClient({ baseUrl: 'https://example.test' });
    const calls: string[] = [];
    globalThis.fetch = async (input) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 });
    };

    await client.listEvidence({ agentHash: 'a'.repeat(64), eventType: 'model.called', traceId: 'trace/1', workspaceId: 'workspace/1' });
    await client.listTraceEvidence('trace/1');

    expect(calls).toEqual([
      'https://example.test/api/evidence?eventType=model.called&agentHash=' + 'a'.repeat(64) + '&traceId=trace%2F1&workspaceId=workspace%2F1',
      'https://example.test/api/traces/trace%2F1/evidence',
    ]);
  });
});

describe('PromptsheonClient eval suite dataset runs', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sets a suite\'s datasets and runs them through the agent', async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ method: init?.method ?? 'GET', url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify({}), { status: 200 });
    }));
    const client = new PromptsheonClient({ baseUrl: 'https://example.test' });

    await client.setSuiteDatasets('suite-1', ['d-1', 'd-2']);
    await client.runSuiteDatasets('suite-1');
    await client.runSuiteDatasets('suite-1', 'release-1');

    expect(calls).toEqual([
      { method: 'PUT', url: 'https://example.test/api/eval-suites/suite-1/datasets', body: { datasetIds: ['d-1', 'd-2'] } },
      { method: 'POST', url: 'https://example.test/api/eval-suites/suite-1/evaluate', body: {} },
      { method: 'POST', url: 'https://example.test/api/eval-suites/suite-1/evaluate', body: { releaseId: 'release-1' } },
    ]);
  });
});
