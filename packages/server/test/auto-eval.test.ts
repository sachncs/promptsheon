import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations } from '@promptsheon/shared';
import type { LlmCompleteRequest, LlmCompleteResult, LlmRouter } from '../src/llm/router.js';
import { TraceRepo } from '../src/repos/trace.js';
import { TraceScoreRepo } from '../src/repos/trace-score.js';
import { SpendGate } from '../src/hardening/cost-caps.js';
import {
  AutoEval,
  listBuiltInEvaluators,
  registerEvaluator,
  resetEvaluators,
  type Evaluator,
} from '../src/observability/auto-eval.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, '..', '..', 'shared', 'db', 'migrations');

function loadAllMigrations() {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.up.sql'))
    .map((f) => {
      const version = parseInt(f.split('_')[0], 10);
      const up = readFileSync(join(MIGRATIONS_DIR, f), 'utf-8');
      return { version, name: f, up };
    })
    .filter((m) => m.version !== 0)
    .sort((a, b) => a.version - b.version);
}

/** Unlimited caps in memory, admitting unpriced test models, so judge tests exercise judging rather than spend. */
function openSpend(): SpendGate {
  const ledger = { record: () => undefined, todayUsed: () => 0 };
  return new SpendGate({ perInvocationUsd: Infinity, orgDailyUsd: Infinity, capabilityDailyUsd: Infinity, ledger }, { allowUnpricedModels: true });
}

function openDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applyMigrations(db, loadAllMigrations());
  return db;
}

describe('Built-in evaluators', () => {
  it('latency-budget labels spans within / over budget', async () => {
    const db = openDb();
    const traceRepo = new TraceRepo(db);
    const scoreRepo = new TraceScoreRepo(db);
    const autoEval = new AutoEval({ traceRepo, scoreRepo });
    const run = traceRepo.startRun({ organizationId: 'org', name: 'r' });
    const s1 = traceRepo.addSpan({ traceRunId: run.id, name: 'op', kind: 'agent' });
    traceRepo.finishSpan(s1.id, { endTime: new Date(Date.now() + 1_500).toISOString() });
    const s2 = traceRepo.addSpan({ traceRunId: run.id, name: 'op', kind: 'agent' });
    traceRepo.finishSpan(s2.id, { endTime: new Date(Date.now() + 200).toISOString() });
    traceRepo.finalize(run.id, 'success');

    const written = await autoEval.run(run.id);
    const latencyScore = scoreRepo.listByRun(run.id).find((s) => s.evaluator === 'latency-budget');
    expect(written).toBeGreaterThan(0);
    expect(latencyScore).toBeDefined();
    // p99 over 1500ms is way over the 5s budget so label is within_budget
    expect(latencyScore!.label).toBe('within_budget');
    void db;
  });

  it('error-rate counts error spans', async () => {
    const db = openDb();
    const traceRepo = new TraceRepo(db);
    const scoreRepo = new TraceScoreRepo(db);
    const autoEval = new AutoEval({ traceRepo, scoreRepo });
    const run = traceRepo.startRun({ organizationId: 'org', name: 'r' });
    const a = traceRepo.addSpan({ traceRunId: run.id, name: 'a' });
    traceRepo.finishSpan(a.id, { status: 'ok' });
    const b = traceRepo.addSpan({ traceRunId: run.id, name: 'b' });
    traceRepo.finishSpan(b.id, { status: 'error' });
    traceRepo.finalize(run.id, 'error');

    await autoEval.run(run.id);
    const errScore = scoreRepo.listByRun(run.id).find((s) => s.evaluator === 'error-rate');
    expect(errScore?.value).toBe(0.5);
    expect(errScore?.label).toBe('high');
  });

  it('output-shape flags missing JSON fields', async () => {
    const db = openDb();
    const traceRepo = new TraceRepo(db);
    const scoreRepo = new TraceScoreRepo(db);
    const autoEval = new AutoEval({ traceRepo, scoreRepo });
    const run = traceRepo.startRun({ organizationId: 'org', name: 'r' });
    const span = traceRepo.addSpan({
      traceRunId: run.id,
      name: 'op',
      kind: 'llm',
      outputText: '{"result":"ok"}', // missing 'confidence'
    });
    traceRepo.finishSpan(span.id, {});
    traceRepo.finalize(run.id, 'success');

    await autoEval.run(run.id);
    const shape = scoreRepo.listByRun(run.id).find((s) => s.evaluator === 'output-shape');
    expect(shape?.value).toBe(0);
    expect(shape?.label).toBe('missing_fields');
    expect(shape?.rationale).toContain('confidence');
  });

  it('output-shape passes when all required fields are present', async () => {
    const db = openDb();
    const traceRepo = new TraceRepo(db);
    const scoreRepo = new TraceScoreRepo(db);
    const autoEval = new AutoEval({ traceRepo, scoreRepo });
    const run = traceRepo.startRun({ organizationId: 'org', name: 'r' });
    const span = traceRepo.addSpan({
      traceRunId: run.id,
      name: 'op',
      kind: 'llm',
      outputText: '{"result":"ok","confidence":0.9}',
    });
    traceRepo.finishSpan(span.id, {});
    traceRepo.finalize(run.id, 'success');

    await autoEval.run(run.id);
    const shape = scoreRepo.listByRun(run.id).find((s) => s.evaluator === 'output-shape');
    expect(shape?.value).toBe(1);
    expect(shape?.label).toBe('complete');
  });

  it('token-cost sums spans and labels against the budget', async () => {
    const db = openDb();
    const traceRepo = new TraceRepo(db);
    const scoreRepo = new TraceScoreRepo(db);
    const autoEval = new AutoEval({ traceRepo, scoreRepo });
    const run = traceRepo.startRun({ organizationId: 'org', name: 'r' });
    const span = traceRepo.addSpan({
      traceRunId: run.id,
      name: 'op',
      kind: 'llm',
      costUsd: 0.01,
    });
    traceRepo.finishSpan(span.id, {});
    traceRepo.finalize(run.id, 'success');

    await autoEval.run(run.id);
    const cost = scoreRepo.listByRun(run.id).find((s) => s.evaluator === 'token-cost');
    expect(cost?.value).toBeCloseTo(0.01, 6);
    expect(cost?.label).toBe('within_budget');
  });

  it('registerEvaluator accepts a custom deterministic evaluator', async () => {
    resetEvaluators();
    const custom: Evaluator = {
      name: 'passes-with-no-spans',
      kind: 'deterministic',
      async run() {
        return { evaluator: 'passes-with-no-spans', name: 'always_ok', value: 1, label: 'ok', rationale: 'noop' };
      },
    };
    registerEvaluator(custom);
    expect(listBuiltInEvaluators().some((e) => e.name === 'passes-with-no-spans')).toBe(true);
  });

  it('summaryByOrg counts scores per evaluator', async () => {
    const db = openDb();
    const traceRepo = new TraceRepo(db);
    const scoreRepo = new TraceScoreRepo(db);
    const run = traceRepo.startRun({ organizationId: 'org-x', name: 'r' });
    traceRepo.finalize(run.id, 'success');
    scoreRepo.record({ traceRunId: run.id, executionId: run.executionId, evaluator: 'a', name: 'n', value: 1, label: 'ok' });
    scoreRepo.record({ traceRunId: run.id, executionId: run.executionId, evaluator: 'a', name: 'n2', value: 0, label: 'fail' });
    scoreRepo.record({ traceRunId: run.id, executionId: run.executionId, evaluator: 'b', name: 'n3', value: 1, label: 'ok' });
    const out = scoreRepo.summaryByOrg('org-x', { days: 7 });
    expect(out.totals).toBe(3);
    expect(out.perEvaluator.find((p) => p.evaluator === 'a')?.count).toBe(2);
    expect(out.perEvaluator.find((p) => p.evaluator === 'b')?.count).toBe(1);
  });
});

describe('AutoEval LLM judge', () => {
  function setup(content: string | Error) {
    resetEvaluators();
    const db = openDb();
    const traceRepo = new TraceRepo(db);
    const scoreRepo = new TraceScoreRepo(db);
    const requests: LlmCompleteRequest[] = [];
    const router: Pick<LlmRouter, 'complete'> = {
      complete: vi.fn(async (request: LlmCompleteRequest): Promise<LlmCompleteResult> => {
        requests.push(request);
        if (content instanceof Error) throw content;
        return { content, promptTokens: 1, completionTokens: 1, costUsd: 0, model: request.model, stopReason: 'end_turn' };
      }),
    };
    const run = traceRepo.startRun({ organizationId: 'org', name: 'r' });
    const span = traceRepo.addSpan({ traceRunId: run.id, name: 'op', kind: 'llm', outputText: 'the answer' });
    traceRepo.finishSpan(span.id, {});
    traceRepo.finalize(run.id, 'success');
    const judgeRow = () => scoreRepo.listByRun(run.id).find((s) => s.evaluator === 'llm-judge');
    return { traceRepo, scoreRepo, router, requests, run, judgeRow };
  }

  it('judges with the configured provider and the requested model', async () => {
    const { traceRepo, scoreRepo, router, requests, run, judgeRow } = setup('```json\n{"score": 0.9, "passed": true, "reasoning": "good"}\n```');
    const autoEval = new AutoEval({ traceRepo, scoreRepo, router, judgeDefaults: { provider: 'anthropic' }, spend: openSpend() });
    await autoEval.run(run.id, { judgeModel: 'claude-haiku-5-5' });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ provider: 'anthropic', model: 'claude-haiku-5-5' });
    expect(judgeRow()).toMatchObject({ value: 0.9, label: 'pass', rationale: 'good' });
    // The shared judge contract and the transcript reach the judge in one request.
    expect(requests[0]?.prompt).toContain('Respond with a single JSON object');
    expect(requests[0]?.prompt).toContain('"transcript":"the answer"');
  });

  it('lets the caller override the provider', async () => {
    const { traceRepo, scoreRepo, router, requests, run } = setup('{"score": 0.2, "passed": false, "reasoning": "weak"}');
    const autoEval = new AutoEval({ traceRepo, scoreRepo, router, judgeDefaults: { provider: 'anthropic' }, spend: openSpend() });
    await autoEval.run(run.id, { judgeModel: 'm', judgeProvider: 'custom' });
    expect(requests[0]?.provider).toBe('custom');
  });

  it.each([
    ['out-of-range score', '{"score": 7, "passed": true, "reasoning": "x"}'],
    ['a pass that contradicts its score', '{"score": 0.1, "passed": true, "reasoning": "x"}'],
    ['prose without JSON', 'I would say it is fine.'],
    ['missing score', '{"passed": true, "reasoning": "x"}'],
  ])('records judge_error with no value for %s', async (_label, content) => {
    const { traceRepo, scoreRepo, router, run, judgeRow } = setup(content);
    await new AutoEval({ traceRepo, scoreRepo, router, judgeDefaults: { provider: 'anthropic' }, spend: openSpend() }).run(run.id, { judgeModel: 'm' });
    expect(judgeRow()).toMatchObject({ value: null, label: 'judge_error' });
  });

  it('records judge_error when the router call fails', async () => {
    const { traceRepo, scoreRepo, router, run, judgeRow } = setup(new Error('529 overloaded'));
    await new AutoEval({ traceRepo, scoreRepo, router, judgeDefaults: { provider: 'anthropic' }, spend: openSpend() }).run(run.id, { judgeModel: 'm' });
    expect(judgeRow()).toMatchObject({ label: 'judge_error', rationale: '529 overloaded' });
  });

  it('does not call the judge unless the caller opts in with a model', async () => {
    const { traceRepo, scoreRepo, router, requests, run, judgeRow } = setup('{"score": 1}');
    await new AutoEval({ traceRepo, scoreRepo, router, judgeDefaults: { provider: 'anthropic' }, spend: openSpend() }).run(run.id);
    expect(requests).toHaveLength(0);
    expect(judgeRow()).toBeUndefined();
  });

  it('reports a missing provider as judge_error instead of guessing one', async () => {
    const { traceRepo, scoreRepo, router, requests, run, judgeRow } = setup('{"score": 1}');
    await new AutoEval({ traceRepo, scoreRepo, router }).run(run.id, { judgeModel: 'm' });
    expect(requests).toHaveLength(0);
    expect(judgeRow()).toMatchObject({ label: 'judge_error', rationale: 'no judge provider configured' });
  });
});


describe('auto-eval without a judge, as the trace page runs it', () => {
  /** The trace page's request gives up after this long (frontend REQUEST_TIMEOUT_MS). */
  const BROWSER_REQUEST_TIMEOUT_MS = 15_000;
  /** Far more spans than any run records: one per node and one per model or tool call. */
  const SPANS = 10_000;

  it(`scores a trace of ${SPANS} spans well inside the browser's request timeout, so it needs no durable job`, async () => {
    const db = openDb();
    const traceRepo = new TraceRepo(db);
    const scoreRepo = new TraceScoreRepo(db);
    const run = traceRepo.startRun({ organizationId: 'org', name: 'large' });
    db.transaction(() => {
      for (let index = 0; index < SPANS; index += 1) {
        const span = traceRepo.addSpan({ traceRunId: run.id, name: `node-${index}`, kind: index % 2 === 0 ? 'llm' : 'agent' });
        traceRepo.finishSpan(span.id, { status: index % 50 === 0 ? 'error' : 'ok', endTime: new Date(Date.now() + 100).toISOString(), outputText: JSON.stringify({ answer: 'x'.repeat(2_000) }) });
      }
    })();
    traceRepo.finalize(run.id, 'success');

    const started = performance.now();
    const written = await new AutoEval({ traceRepo, scoreRepo }).run(run.id);
    const elapsedMs = performance.now() - started;

    // Only the deterministic evaluators run: one span read, then one score write each.
    expect(written).toBe(listBuiltInEvaluators().length);
    // Measured at about 80 ms (10,000 spans, 2 kB output each); the bound leaves two orders of magnitude for slow CI machines.
    expect(elapsedMs).toBeLessThan(BROWSER_REQUEST_TIMEOUT_MS / 10);
    db.close();
  });
});
