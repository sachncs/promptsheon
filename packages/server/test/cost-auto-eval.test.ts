import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { SpendGate, type CostLimitConfig } from '../src/hardening/cost-caps.js';
import type { LlmCompleteRequest, LlmCompleteResult, LlmRouter } from '../src/llm/router.js';
import { AutoEval, resetEvaluators } from '../src/observability/auto-eval.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { TraceRepo } from '../src/repos/trace.js';
import { TraceScoreRepo } from '../src/repos/trace-score.js';
import { buildTestDb } from './helpers/db.js';

const VERDICT = '{"score": 0.9, "passed": true, "reasoning": "good"}';

const openDbs: Database.Database[] = [];
afterEach(() => { for (const db of openDbs.splice(0)) db.close(); });

function setup(orgDailyUsd: number) {
  resetEvaluators();
  const db = buildTestDb();
  openDbs.push(db);
  const traceRepo = new TraceRepo(db);
  const scoreRepo = new TraceScoreRepo(db);
  const caps: CostLimitConfig = { perInvocationUsd: 1, orgDailyUsd, capabilityDailyUsd: 1, ledger: new SqliteCostLedger(db) };
  const requests: LlmCompleteRequest[] = [];
  const router: Pick<LlmRouter, 'complete'> = {
    async complete(request): Promise<LlmCompleteResult> {
      requests.push(request);
      return { content: VERDICT, promptTokens: 100, completionTokens: 20, costUsd: 0.0004, model: request.model, stopReason: 'end_turn' };
    },
  };
  const run = traceRepo.startRun({ organizationId: 'org-1', name: 'r' });
  const span = traceRepo.addSpan({ traceRunId: run.id, name: 'op', kind: 'llm', outputText: 'the answer' });
  traceRepo.finishSpan(span.id, {});
  traceRepo.finalize(run.id, 'success');
  const autoEval = new AutoEval({ traceRepo, scoreRepo, router, judgeDefaults: { provider: 'anthropic' }, spend: new SpendGate(caps) });
  const judgeRow = () => scoreRepo.listByRun(run.id).find((score) => score.evaluator === 'llm-judge');
  return { autoEval, run, requests, caps, judgeRow };
}

describe('auto-eval judge spend', () => {
  it('does not call the judge once the org cap is spent', async () => {
    const { autoEval, run, requests, caps, judgeRow } = setup(0.01);
    caps.ledger.record('org-1', 'other', 0.01);

    await autoEval.run(run.id, { judgeModel: 'claude-haiku-5-5' });

    expect(requests).toHaveLength(0);
    expect(judgeRow()).toMatchObject({ value: null, label: 'judge_error', rationale: expect.stringContaining('cost cap') });
  });

  it("books the judge's spend to the trace's organization", async () => {
    const { autoEval, run, caps, judgeRow } = setup(1);

    await autoEval.run(run.id, { judgeModel: 'claude-haiku-5-5' });

    expect(judgeRow()).toMatchObject({ label: 'pass' });
    expect(caps.ledger.todayUsed('org-1', 'auto-eval')).toBeCloseTo(0.0004, 9);
  });
});
