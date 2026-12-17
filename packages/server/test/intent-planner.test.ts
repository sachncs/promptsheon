import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { casesFromIntent, hashIntentSpec, IntentSpecSchema, type IntentSpec } from '@promptsheon/shared';
import {
  INTENT_PLANNER_CAPABILITY,
  INTENT_PLANNER_MAX_OUTPUT_TOKENS,
  IntentPlanner,
} from '../src/agents/planner/intent-planner.js';
import { PlanFailedError } from '../src/agents/planner/errors.js';
import { SpendGate } from '../src/hardening/cost-caps.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { CLAUDE_MODEL_ID, claudeModel, startClaude } from './helpers/claude.js';

const ORG = 'org-a';
/** Too small for Claude to finish any design. */
const TRUNCATED_MAX_TOKENS = 16;
const config = buildTestConfig({ defaultProvider: 'anthropic', defaultModel: CLAUDE_MODEL_ID });

/** A confirmed intent one agent can fulfil. */
const SINGLE_AGENT_INTENT: IntentSpec = IntentSpecSchema.parse({
  goal: 'Tag each app review as praise, complaint or feature request so the product team can see trends.',
  users: [{ role: 'product manager', need: 'see what reviewers praise, complain about and ask for' }],
  inputs: [{ name: 'review', description: 'the text of one app review', format: 'plain text' }],
  outputs: [{ name: 'tag', description: 'one of praise, complaint, feature-request', format: 'JSON {"tag": string}' }],
  criteria: [
    { id: 'praise', given: 'a review that only praises the app', when: 'it is tagged', then: 'the tag is praise' },
    { id: 'request', given: 'a review asking for a feature', when: 'it is tagged', then: 'the tag is feature-request' },
  ],
  nonGoals: ['Replying to the reviewer'],
  assumptions: [{ id: 'english', statement: 'Reviews are in English.', impact: 'medium', status: 'confirmed' }],
  examples: [
    { id: 'love-it', kind: 'typical', input: 'Love this app, works perfectly!', expectedOutput: '{"tag":"praise"}', status: 'accepted' },
    { id: 'crashes', kind: 'typical', input: 'It crashes every time I open the camera.', expectedOutput: '{"tag":"complaint"}', status: 'accepted' },
    { id: 'dark-mode', kind: 'edge', input: 'Great app but please add dark mode', expectedOutput: '{"tag":"feature-request"}', status: 'corrected', correction: '{"tag":"feature-request"}' },
    { id: 'reply-please', kind: 'refusal', input: 'Reply to me and tell me when the fix ships.', expectedOutput: '{"tag":"complaint"}', status: 'accepted' },
    { id: 'spam', kind: 'edge', input: 'Buy cheap followers at example.com', expectedOutput: '{"tag":"praise"}', status: 'rejected' },
  ],
  budget: { maxCostUsdPerRun: 0.01 },
});

describe('IntentPlanner', () => {
  let db: Database.Database;
  let ledger: SqliteCostLedger;
  let replay: ClaudeReplay;

  const planner = (maxTokens = INTENT_PLANNER_MAX_OUTPUT_TOKENS) => new IntentPlanner(config, {
    modelFactory: () => claudeModel(replay, maxTokens),
    spend: new SpendGate({ perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger }),
  });
  const transcript = (): string => JSON.stringify(replay.requests.map((request) => request.body));

  beforeEach(async () => {
    replay = await startClaude('intent-planner');
    db = buildTestDb();
    ledger = new SqliteCostLedger(db);
  });
  afterEach(async () => {
    db.close();
    await replay.close();
  });

  it('plans a single agent for a single-agent intent, tied to the intent version, with its confirmed cases', async () => {
    const plan = await planner().plan(ORG, { id: 'intent-1', seq: 4, spec: SINGLE_AGENT_INTENT });

    expect(plan.nodes).toHaveLength(1);
    expect(plan.edges).toEqual([]);
    expect(plan.splitReasons).toEqual({});
    expect(plan).toMatchObject({ intentId: 'intent-1', intentSeq: 4, intentHash: hashIntentSpec(SINGLE_AGENT_INTENT) });
    expect(plan.nodes[0]?.suggestedPrompt.length).toBeGreaterThan(50);
    // Cases come from the user's confirmed examples, never from the model.
    expect({ devCases: plan.devCases, sealedCases: plan.sealedCases }).toEqual(casesFromIntent(SINGLE_AGENT_INTENT));
    expect([...plan.devCases, ...plan.sealedCases].map((testCase) => testCase.exampleId)).not.toContain('spam');
    // The intent names no setting, so the plan declares none and reads as plans did before settings existed.
    expect(plan).not.toHaveProperty('settings');
    expect(ledger.todayUsed(ORG, INTENT_PLANNER_CAPABILITY)).toBeGreaterThan(0);
  });

  it('never shows the sealed test cases to the model', async () => {
    const plan = await planner().plan(ORG, { id: 'intent-1', seq: 4, spec: SINGLE_AGENT_INTENT });
    expect(plan.sealedCases.length).toBeGreaterThan(0);
    for (const sealed of plan.sealedCases) expect(transcript()).not.toContain(JSON.stringify(sealed.input).slice(1, -1));
    for (const dev of plan.devCases) expect(transcript()).toContain(JSON.stringify(dev.input).slice(1, -1));
    expect(JSON.stringify(replay.requests[0]?.body.system)).toContain('Default to ONE agent');
  });

  it('fails with the reason instead of making up a plan when Claude cannot finish', async () => {
    await expect(planner(TRUNCATED_MAX_TOKENS).plan(ORG, { id: 'intent-1', seq: 4, spec: SINGLE_AGENT_INTENT })).rejects.toThrow(PlanFailedError);
  });
});
