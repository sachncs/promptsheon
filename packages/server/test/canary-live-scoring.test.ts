import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import type { Manifest } from '@promptsheon/shared';
import { EvaluationAgent } from '../src/agents/evaluation/evaluation.js';
import { CanaryLiveScoring } from '../src/application/canary-live-scoring.js';
import type { SampledLiveRun } from '../src/application/execution-service.js';
import { SpendGate } from '../src/hardening/cost-caps.js';
import { CanaryLiveScoreRepo } from '../src/repos/canary-live-score.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { DatasetRepo } from '../src/repos/dataset.js';
import { ReleaseRepo } from '../src/repos/release.js';
import { EVAL_JUDGE_CAPABILITY } from '../src/routes/eval.js';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { seedCapability, seedRelease } from './application/release-fixtures.js';
import { buildTestConfig } from './helpers/config.js';
import { CLAUDE_MODEL_ID, startClaude } from './helpers/claude.js';
import { buildTestDb } from './helpers/db.js';
import { buildManifest, buildSubCapability } from './helpers/manifest.js';

const ORG = 'org-1';
const CAP = 'cap-1';

/**
 * Judges the scoring builds reach this endpoint, so `replay.requests` shows
 * whether a billable call was made. No test here records or replays one.
 */
let replay: ClaudeReplay;

describe('CanaryLiveScoring', () => {
  let db: Database.Database;
  let scores: CanaryLiveScoreRepo;
  let datasetId: string;
  let canaryId: string;
  let stableId: string;
  const logger = { warn: vi.fn() };

  beforeEach(async () => {
    replay = await startClaude('canary-live-scoring');
    db = buildTestDb();
    datasetId = seedCapability(db, ORG, CAP).datasetId;
    stableId = seedRelease(db, CAP, 1, 'active').id;
    canaryId = seedRelease(db, CAP, 2, 'canary').id;
    scores = new CanaryLiveScoreRepo(db);
    new DatasetRepo(db).addCase(datasetId, { inputs: JSON.stringify({ question: 'capital of France', locale: 'en' }), expected: '"Paris"' });
  });
  afterEach(async () => {
    db.close();
    await replay.close();
  });

  const config = () => buildTestConfig({ defaultProvider: 'anthropic', defaultModel: CLAUDE_MODEL_ID, baseUrls: { anthropic: replay.url }, credentials: { anthropicApiKey: 'replayed' } });

  /** The scoring with the release scorers the server builds, judges billed through `gate`. */
  function scoring(gate?: SpendGate): CanaryLiveScoring {
    const judges = new EvaluationAgent(config());
    return new CanaryLiveScoring({
      releases: new ReleaseRepo(db),
      datasets: new DatasetRepo(db),
      scores,
      scorerFor: (organizationId, onSpent, signal) => judges.billedTo(gate, { orgId: organizationId, capabilityId: EVAL_JUDGE_CAPABILITY }, onSpent, signal),
      logger,
      now: () => new Date('2026-12-17T10:00:00Z'),
    });
  }

  function sampled(input: { answer: string; inputs: Record<string, unknown>; scorers?: string[]; status?: 'completed' | 'failed'; arm?: 'canary' | 'stable' }): SampledLiveRun {
    const manifest: Manifest = buildManifest([buildSubCapability('a')], [], { evaluation: { datasets: [], scorers: input.scorers ?? [], passThreshold: 0.5 } });
    const arm = input.arm ?? 'canary';
    return {
      organizationId: ORG,
      executionJobId: crypto.randomUUID(),
      servedReleaseId: arm === 'canary' ? canaryId : stableId,
      sample: { canaryReleaseId: canaryId, arm },
      manifest,
      inputs: input.inputs,
      trace: {
        executionId: 'e', manifestHash: 'h', status: input.status ?? 'completed', startedAt: '', endedAt: '', totalCost: 0, totalLatencyMs: 0, totalTokens: 0,
        ...(input.status === 'failed' ? { error: 'provider down' } : {}),
        nodeResults: { a: { nodeId: 'a', status: 'completed', output: input.answer, latencyMs: 0, costUsd: 0, totalTokens: 0, error: '' } },
      },
    };
  }

  const recorded = () => scores.listForCanaryInOrg(canaryId, ORG, null).map(({ arm, outcome, scorer, reason, releaseId, costUsd }) => ({ arm, outcome, scorer, reason, releaseId, costUsd }));

  it('scores a run with the release\'s deterministic scorer against the dataset case with the same inputs, in any key order', async () => {
    await scoring().score(sampled({ answer: 'Paris', inputs: { locale: 'en', question: 'capital of France' } }));
    await scoring().score(sampled({ answer: 'Lyon', inputs: { question: 'capital of France', locale: 'en' }, arm: 'stable' }));

    expect(recorded()).toEqual([
      { arm: 'canary', outcome: 'pass', scorer: 'deterministic', reason: 'actual output matches expected output', releaseId: canaryId, costUsd: 0 },
      { arm: 'stable', outcome: 'fail', scorer: 'deterministic', reason: 'actual output does not match expected output', releaseId: stableId, costUsd: 0 },
    ]);
    expect(replay.requests).toHaveLength(0);
  });

  it('leaves a run unscored when its scorer needs a reference and no case has its inputs', async () => {
    await scoring().score(sampled({ answer: 'Paris', inputs: { question: 'capital of Spain' } }));
    expect(recorded()).toEqual([expect.objectContaining({ outcome: 'unscored', reason: "scorer 'deterministic' needs a reference answer, and no dataset case has these inputs" })]);
  });

  it('scores a failed run as a failure, without a scorer', async () => {
    await scoring().score(sampled({ answer: '', inputs: { question: 'anything' }, status: 'failed', scorers: ['correctness'] }));
    expect(recorded()).toEqual([expect.objectContaining({ outcome: 'fail', scorer: 'correctness', reason: 'the run failed: provider down', costUsd: 0 })]);
    expect(replay.requests).toHaveLength(0);
  });

  it('respects the organization\'s cost cap: a judged scorer refused by the spend gate makes no model call and the sample is an error', async () => {
    const ledger = new SqliteCostLedger(db);
    ledger.record(ORG, 'other', 0.01);
    const gate = new SpendGate({ perInvocationUsd: 1, orgDailyUsd: 0.01, capabilityDailyUsd: 1, ledger });

    await scoring(gate).score(sampled({ answer: 'Paris', inputs: { question: 'capital of France', locale: 'en' }, scorers: ['correctness'] }));

    expect(replay.requests).toHaveLength(0);
    expect(recorded()).toEqual([expect.objectContaining({ outcome: 'error', scorer: 'correctness', costUsd: 0 })]);
  });

  it('records a run once, however often it is scored', async () => {
    const run = sampled({ answer: 'Paris', inputs: { question: 'capital of France', locale: 'en' } });
    await scoring().score(run);
    await scoring().score(run);
    expect(recorded()).toHaveLength(1);
  });

  it('never rejects: a sample it cannot record is logged and the run is left alone', async () => {
    const failing = new CanaryLiveScoring({
      releases: new ReleaseRepo(db),
      datasets: new DatasetRepo(db),
      scores: { record: () => { throw new Error('disk full'); } },
      scorerFor: () => new EvaluationAgent(config()),
      logger,
    });
    await expect(failing.score(sampled({ answer: 'Paris', inputs: {} }))).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ canaryReleaseId: canaryId }), 'a sampled live run could not be scored');
  });
});
