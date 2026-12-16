import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTraceService } from '../src/application/trace-service.js';
import { requireAdmin } from '../src/middleware/admin.js';
import { TraceRepo, type TraceRun } from '../src/repos/trace.js';
import { TraceScoreRepo } from '../src/repos/trace-score.js';
import { registerTraceRoutes } from '../src/routes/trace.js';
import { registerTraceScoreRoutes } from '../src/routes/trace-score.js';
import { asMember, buildEnforcedTestDb, memberApp } from './helpers/member-app.js';

const OURS = '00000000-0000-4000-8000-0000000000a1';
const THEIRS = '00000000-0000-4000-8000-0000000000b2';
const DAY_MS = 86_400_000;

/**
 * Behaviour of the trace and trace-score read routes over real repositories:
 * what each aggregate counts, that it counts only the caller's organization,
 * the admin-only rule, and query validation. No evaluator runs.
 */
describe('trace read routes', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let traces: TraceRepo;
  let scores: TraceScoreRepo;

  /** A finished run of `organizationId` with one LLM span of `tokens` tokens costing `cost`. */
  const run = (organizationId: string, options: { name?: string; environment?: string; model?: string; status?: 'success' | 'error'; tokens?: number; cost?: number } = {}): TraceRun => {
    const started = traces.startRun({ organizationId, name: options.name ?? 'agent', environment: options.environment ?? 'dev', model: options.model ?? 'claude-haiku-5-5' });
    traces.addSpan({ traceRunId: started.id, name: 'llm call', kind: 'llm', model: options.model ?? 'claude-haiku-5-5', totalTokens: options.tokens ?? 100, costUsd: options.cost ?? 0.01, inputText: 'question', outputText: 'answer' });
    traces.finalize(started.id, options.status ?? 'success');
    return traces.findById(started.id)!;
  };
  const backdate = (id: string, days: number) => {
    db.prepare('UPDATE trace_runs SET start_time = ? WHERE id = ?').run(new Date(Date.now() - days * DAY_MS).toISOString(), id);
  };
  const get = (url: string, role: 'viewer' | 'editor' | 'approver' | 'admin' = 'admin', org = OURS) =>
    app.inject({ method: 'GET', url, headers: asMember(org, role) });

  beforeEach(async () => {
    db = buildEnforcedTestDb();
    traces = new TraceRepo(db);
    scores = new TraceScoreRepo(db);
    const service = createTraceService({
      traces,
      scores,
      evaluator: { run: async () => { throw new Error('no evaluator runs in a read'); } },
    });
    app = await memberApp((instance) => {
      registerTraceRoutes(instance, { service, requireAdmin });
      registerTraceScoreRoutes(instance, { service });
    });
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  /** Every route here is admin-only; any other member is refused and a caller without an organization is unauthenticated. */
  it.each([
    ['/api/traces/rollup'],
    ['/api/traces/summary'],
    ['/api/traces/00000000-0000-4000-8000-000000000001'],
    ['/api/traces/00000000-0000-4000-8000-000000000001/scores'],
    ['/api/scores/summary'],
  ])('refuses %s to every role but admin', async (url) => {
    for (const role of ['viewer', 'editor', 'approver'] as const) {
      const response = await get(url, role);
      expect(response.statusCode, role).toBe(403);
      expect(response.json().error.code).toBe('INSUFFICIENT_ROLE');
    }
    const anonymous = await app.inject({ method: 'GET', url });
    expect(anonymous.statusCode).toBe(401);
  });

  describe('GET /api/traces', () => {
    it('keeps the runs that started within fromTime and toTime, for the caller\'s organization only', async () => {
      const recent = run(OURS, { name: 'recent' });
      const old = run(OURS, { name: 'old' });
      backdate(old.id, 2);
      const theirs = run(THEIRS, { name: 'theirs' });
      const from = new Date(Date.now() - DAY_MS).toISOString();
      const to = new Date(Date.now() + 60_000).toISOString();

      const windowed = await get(`/api/traces?fromTime=${encodeURIComponent(from)}&toTime=${encodeURIComponent(to)}`);
      expect(windowed.statusCode).toBe(200);
      const body = windowed.json() as { items: Array<{ id: string }>; total: number };
      expect(body.items.map((item) => item.id)).toEqual([recent.id]);
      expect(body.total).toBe(1);
      expect(body.items.map((item) => item.id)).not.toContain(theirs.id);

      const all = (await get('/api/traces')).json() as { total: number };
      expect(all.total).toBe(2);
    });

    it('refuses a window bound that is not a UTC ISO-8601 instant', async () => {
      for (const bad of ['yesterday', '2026-12-14 10:00:00', '2026-12-14T10:00:00+02:00']) {
        const response = await get(`/api/traces?fromTime=${encodeURIComponent(bad)}`);
        expect(response.statusCode, bad).toBe(422);
      }
    });

    it('lists the most expensive runs first with sort=cost, and refuses an unknown order', async () => {
      const cheap = run(OURS, { name: 'cheap', cost: 0.0002 });
      const dear = run(OURS, { name: 'dear', cost: 0.0009 });
      const sorted = (await get('/api/traces?sort=cost')).json() as { items: Array<{ id: string; capability: unknown }> };
      expect(sorted.items.map((item) => item.id)).toEqual([dear.id, cheap.id]);
      // A run that cannot be tied to a capability says so rather than omitting the field.
      expect(sorted.items[0]?.capability).toBeNull();
      expect((await get('/api/traces?sort=tokens')).statusCode).toBe(422);
    });
  });

  describe('GET /api/traces/rollup', () => {
    it('sums tokens, cost and runs per day over the window, for the caller\'s organization only', async () => {
      run(OURS, { tokens: 100, cost: 0.25 });
      run(OURS, { tokens: 50, cost: 0.5, environment: 'prod' });
      run(THEIRS, { tokens: 9_999, cost: 99 });
      backdate(run(OURS, { tokens: 7, cost: 1 }).id, 40);
      const today = new Date().toISOString().slice(0, 10);

      const response = await get('/api/traces/rollup');

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ orgId: OURS, days: 30, environment: null, items: [{ day: today, tokens: 150, cost: 0.75, runs: 2 }] });

      const wider = await get('/api/traces/rollup?days=60');
      expect(wider.json<{ items: Array<{ tokens: number }> }>().items.map((item) => item.tokens)).toEqual([150, 7]);
    });

    it('narrows to one environment', async () => {
      run(OURS, { tokens: 100, environment: 'dev' });
      run(OURS, { tokens: 50, environment: 'prod' });

      const response = await get('/api/traces/rollup?environment=prod');

      expect(response.json()).toMatchObject({ environment: 'prod', items: [{ tokens: 50, runs: 1 }] });
    });

    it('rejects a window outside 1 to 365 days', async () => {
      for (const days of ['0', '366', 'week']) {
        const response = await get(`/api/traces/rollup?days=${days}`);
        expect(response.statusCode, days).toBe(422);
        expect(response.json().error).toMatchObject({ code: 'VALIDATION_ERROR', message: expect.any(String) });
      }
    });
  });

  describe('GET /api/traces/summary', () => {
    it('reports runs, errors, tokens, cost and per-model health for the caller\'s organization only', async () => {
      run(OURS, { model: 'model-a', tokens: 100, cost: 0.5 });
      run(OURS, { model: 'model-a', tokens: 20, cost: 0.25, status: 'error' });
      run(OURS, { model: 'model-b', tokens: 30, cost: 0.25 });
      run(THEIRS, { model: 'model-c', tokens: 5_000, cost: 50, status: 'error' });
      backdate(run(OURS, { model: 'model-old' }).id, 10);

      const response = await get('/api/traces/summary?days=7');

      expect(response.statusCode).toBe(200);
      const body = response.json<{ orgId: string; days: number; summary: Record<string, unknown> }>();
      expect(body).toMatchObject({
        orgId: OURS,
        days: 7,
        summary: {
          runs: 3,
          errors: 1,
          tokens: 150,
          cost: 1,
          averageLatencyMs: expect.any(Number),
          models: [
            { model: 'model-a', runs: 2, errors: 1, tokens: 120, cost: 0.75 },
            { model: 'model-b', runs: 1, errors: 0, tokens: 30, cost: 0.25 },
          ],
        },
      });
      expect(response.body).not.toContain('model-c');
    });

    it('defaults the window to 30 days and rejects one past 365', async () => {
      expect((await get('/api/traces/summary')).json()).toMatchObject({ days: 30, summary: { runs: 0, errors: 0 } });
      const invalid = await get('/api/traces/summary?days=400');
      expect(invalid.statusCode).toBe(422);
      expect(invalid.json().error.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('GET /api/traces/:id', () => {
    it('returns the run with its spans', async () => {
      const finished = run(OURS, { name: 'support-agent', tokens: 42, cost: 0.1 });

      const response = await get(`/api/traces/${finished.id}`);

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        run: expect.objectContaining({ id: finished.id, organizationId: OURS, name: 'support-agent', status: 'success', totalTokens: 42, totalCostUsd: 0.1, endTime: expect.any(String) }),
        spans: [expect.objectContaining({ traceRunId: finished.id, name: 'llm call', kind: 'llm', totalTokens: 42, inputText: 'question', outputText: 'answer' })],
      });
    });

    it('answers 404 for another organization\'s run and for an unknown id alike', async () => {
      const foreign = run(THEIRS, { name: 'their-agent' });
      for (const id of [foreign.id, '00000000-0000-4000-8000-0000000000ff']) {
        const response = await get(`/api/traces/${id}`);
        expect(response.statusCode).toBe(404);
        expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'trace run not found' } });
      }
    });

    it('rejects an id that is not a UUID', async () => {
      const response = await get('/api/traces/not-a-uuid');
      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('GET /api/traces/:id/scores', () => {
    it('lists the scores recorded against the run, oldest first, with their count', async () => {
      const finished = run(OURS);
      const other = run(OURS);
      scores.record({ traceRunId: finished.id, evaluator: 'latency-budget', name: 'latency', value: 1 });
      scores.record({ traceRunId: finished.id, evaluator: 'output-shape', name: 'shape', value: 0, label: 'fail', rationale: 'not JSON' });
      scores.record({ traceRunId: other.id, evaluator: 'latency-budget', name: 'latency', value: 1 });

      const response = await get(`/api/traces/${finished.id}/scores`);

      expect(response.statusCode).toBe(200);
      const body = response.json<{ run: { id: string }; items: Array<Record<string, unknown>>; total: number }>();
      expect(body.run.id).toBe(finished.id);
      expect(body.total).toBe(2);
      expect(body.items).toEqual([
        expect.objectContaining({ traceRunId: finished.id, evaluator: 'latency-budget', name: 'latency', value: 1 }),
        expect.objectContaining({ traceRunId: finished.id, evaluator: 'output-shape', value: 0, label: 'fail', rationale: 'not JSON' }),
      ]);
    });

    it('pages the scores in order and reports the run\'s total, not the page\'s length', async () => {
      const finished = run(OURS);
      for (const name of ['first', 'second', 'third']) {
        scores.record({ traceRunId: finished.id, evaluator: 'latency-budget', name, value: 1 });
      }

      const names = async (query: string) => {
        const response = await get(`/api/traces/${finished.id}/scores?${query}`);
        expect(response.statusCode, query).toBe(200);
        const body = response.json<{ items: Array<{ name: string }>; total: number }>();
        expect(body.total, query).toBe(3);
        return body.items.map((score) => score.name);
      };

      expect(await names('page=1&pageSize=2')).toEqual(['first', 'second']);
      expect(await names('page=2&pageSize=2')).toEqual(['third']);
      expect(await names('page=3&pageSize=2')).toEqual([]);
    });

    it('answers 404 for another organization\'s run without listing its scores', async () => {
      const foreign = run(THEIRS);
      scores.record({ traceRunId: foreign.id, evaluator: 'secret-judge', name: 'quality', value: 0.2 });

      const response = await get(`/api/traces/${foreign.id}/scores`);

      expect(response.statusCode).toBe(404);
      expect(response.body).not.toContain('secret-judge');
    });

    it('rejects a malformed id and a page size past 200', async () => {
      const finished = run(OURS);
      for (const url of ['/api/traces/not-a-uuid/scores', `/api/traces/${finished.id}/scores?pageSize=201`]) {
        const response = await get(url);
        expect(response.statusCode, url).toBe(422);
        expect(response.json().error.code).toBe('VALIDATION_ERROR');
      }
    });
  });

  describe('GET /api/scores/summary', () => {
    it('counts the organization\'s scores in the window, per evaluator', async () => {
      const ours = run(OURS);
      const theirs = run(THEIRS);
      scores.record({ traceRunId: ours.id, evaluator: 'latency-budget', name: 'latency', value: 1 });
      scores.record({ traceRunId: ours.id, evaluator: 'latency-budget', name: 'latency', value: 0 });
      scores.record({ traceRunId: ours.id, evaluator: 'output-shape', name: 'shape', value: 1 });
      const old = scores.record({ traceRunId: ours.id, evaluator: 'output-shape', name: 'shape', value: 1 });
      db.prepare('UPDATE trace_scores SET created_at = ? WHERE id = ?').run(new Date(Date.now() - 10 * DAY_MS).toISOString(), old.id);
      scores.record({ traceRunId: theirs.id, evaluator: 'their-judge', name: 'quality', value: 1 });

      const response = await get('/api/scores/summary');

      expect(response.statusCode).toBe(200);
      const body = response.json<{ orgId: string; days: number; totals: number; perEvaluator: Array<{ evaluator: string; count: number }> }>();
      expect(body).toMatchObject({ orgId: OURS, days: 7, totals: 3 });
      expect(body.perEvaluator.sort((a, b) => a.evaluator.localeCompare(b.evaluator))).toEqual([
        { evaluator: 'latency-budget', count: 2 },
        { evaluator: 'output-shape', count: 1 },
      ]);

      const filtered = await get('/api/scores/summary?days=30&evaluator=output-shape');
      expect(filtered.json()).toEqual({ orgId: OURS, days: 30, totals: 2, perEvaluator: [{ evaluator: 'output-shape', count: 2 }] });
    });

    it('rejects a window outside 1 to 90 days and an empty evaluator', async () => {
      for (const query of ['days=0', 'days=91', 'evaluator=']) {
        const response = await get(`/api/scores/summary?${query}`);
        expect(response.statusCode, query).toBe(422);
        expect(response.json().error).toMatchObject({ code: 'VALIDATION_ERROR', message: expect.any(String) });
      }
    });
  });
});
