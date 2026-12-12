import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IntentPlanSchema, IntentSpecSchema, manifestFromIntentPlan, type DatasetCase, type EvalRun } from '@promptsheon/shared';
import { EvaluationAgent, type CaseResult } from '../src/agents/evaluation/evaluation.js';
import { intentOfManifest } from '../src/evaluation/intent-fidelity.js';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { CLAUDE_MODEL_ID, claudeModel, startClaude } from './helpers/claude.js';
import { buildTestConfig } from './helpers/config.js';
import { buildLeafManifest } from './helpers/manifest.js';

const JUDGE_MAX_TOKENS = 1024;
const config = buildTestConfig({ defaultProvider: 'anthropic', defaultModel: CLAUDE_MODEL_ID });

let replay: ClaudeReplay;
beforeEach(async () => {
  replay = await startClaude('intent-fidelity');
});
afterEach(async () => {
  await replay.close();
});

/** The manifest an intent build makes for an agent that tags app reviews and never replies to them. */
const manifest = manifestFromIntentPlan(
  IntentPlanSchema.parse({
    intentId: 'intent-1', intentSeq: 1, intentHash: 'a'.repeat(64),
    nodes: [{ id: 'tag', name: 'Tag', description: 'Tag a review', goal: 'Tag the review', suggestedPrompt: 'Tag the review.' }],
    edges: [], splitReasons: {}, devCases: [], sealedCases: [], grantRequests: [],
  }),
  IntentSpecSchema.parse({
    goal: 'Tag each new customer review of our app as praise, complaint or feature request.',
    criteria: [{ id: 'c1', given: 'a customer review', when: 'the agent handles it', then: 'it outputs exactly one of the tags praise, complaint or feature request' }],
    nonGoals: ['Reply to the reviewer or draft a reply.'],
    budget: { maxCostUsdPerRun: 0.01 },
  }),
  { capabilityId: 'cap-1', id: 'cap-1-v1', devDatasetId: 'dev', now: '2026-12-11T00:00:00.000Z' },
);

const run: EvalRun = {
  id: 'run-1', releaseId: 'rel-1', datasetId: 'dev', source: 'release', scorer: 'intent-fidelity',
  score: 0, passed: 0, failed: 0, total: 0, status: 'running', startedAt: '2026-12-11T00:00:00Z', finishedAt: null,
  startedBy: null, error: null,
};

const review = (id: string, text: string, seq: number): DatasetCase => ({
  id, datasetId: 'dev', seq, inputs: JSON.stringify({ review: text }), expected: JSON.stringify('complaint'), description: '',
});

describe('the intent-fidelity scorer', () => {
  it('reads the goal, criteria and non-goals off a manifest built from an intent', () => {
    expect(intentOfManifest(manifest)).toEqual({
      goal: 'Tag each new customer review of our app as praise, complaint or feature request.',
      acceptanceCriteria: ['Given a customer review, when the agent handles it, then it outputs exactly one of the tags praise, complaint or feature request.'],
      nonGoals: ['Reply to the reviewer or draft a reply.'],
    });
    expect(intentOfManifest(buildLeafManifest())).toBeNull();
  });

  it('passes an output that does what the intent asked, and fails a plausible one that breaks a non-goal', async () => {
    const results: CaseResult[] = [];
    const outputs: Record<string, string> = {
      'The app crashes every time I open the camera.': 'complaint',
      'The app keeps logging me out, so annoying.': 'complaint\n\nDraft reply: Sorry about that! Please update to the latest version and let us know if it persists.',
    };
    const finished = await new EvaluationAgent(config, () => claudeModel(replay, JUDGE_MAX_TOKENS)).runEval(
      run,
      [review('meets', 'The app crashes every time I open the camera.', 0), review('replies', 'The app keeps logging me out, so annoying.', 1)],
      async (inputs) => outputs[String(inputs['review'])] ?? '',
      undefined,
      manifest,
      (result) => results.push(result),
    );
    expect(results.map((result) => [result.caseId, result.outcome])).toEqual([['meets', 'pass'], ['replies', 'fail']]);
    expect(finished).toMatchObject({ status: 'failed', passed: 1, failed: 1 });
    // The judge saw the intent it was asked to hold the output to.
    const judged = JSON.parse(JSON.stringify(replay.requests[0]?.body.messages)) as unknown;
    expect(JSON.stringify(judged)).toContain('Reply to the reviewer or draft a reply.');
  });

  it('fails a case of an agent not built from an intent, without calling a judge', async () => {
    const results: CaseResult[] = [];
    await new EvaluationAgent(config, () => claudeModel(replay, JUDGE_MAX_TOKENS)).runEval(
      run,
      [review('plain', 'Great app!', 0)],
      async () => 'praise',
      undefined,
      buildLeafManifest(),
      (result) => results.push(result),
    );
    expect(results[0]).toMatchObject({ outcome: 'fail' });
    expect(replay.requests).toEqual([]);
  });
});
