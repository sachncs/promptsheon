import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { confirmationGaps, hashIntentSpec, IntentSpecSchema, type IntentSpec } from '@promptsheon/shared';
import {
  ELICITATION_CAPABILITY,
  ELICITATION_MAX_OUTPUT_TOKENS,
  ElicitationFailedError,
  elicitationRoundSchema,
  IntentElicitationAgent,
  MAX_INTENT_REQUEST_CHARS,
} from '../src/agents/intent/elicitation.js';
import { CostCapExceededError, SpendGate } from '../src/hardening/cost-caps.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';
import type { ClaudeReplay } from '../evals/claude-replay.js';
import { CLAUDE_MODEL_ID, claudeModel, startClaude } from './helpers/claude.js';

const ORG = 'org-a';
const config = buildTestConfig({ defaultProvider: 'anthropic', defaultModel: CLAUDE_MODEL_ID });

const REQUEST = `I want an agent that reads the emails coming into our support inbox and sorts each one into billing, bug report or other, so the right team picks it up. It should not reply to customers.`;

describe('IntentElicitationAgent', () => {
  let db: Database.Database;
  let ledger: SqliteCostLedger;
  let replay: ClaudeReplay;
  let agent: IntentElicitationAgent;

  beforeEach(async () => {
    replay = await startClaude('intent-elicitation');
    db = buildTestDb();
    ledger = new SqliteCostLedger(db);
    agent = new IntentElicitationAgent(config, {
      modelFactory: () => claudeModel(replay, ELICITATION_MAX_OUTPUT_TOKENS),
      spend: new SpendGate({ perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger }),
    });
  });
  afterEach(async () => {
    db.close();
    await replay.close();
  });

  it('drafts a spec with rated assumptions, examples of every kind and one question per assumption that matters', async () => {
    const round = await agent.elicit(ORG, REQUEST);

    expect(round.restatement.length).toBeGreaterThan(0);
    expect(round.spec.goal.length).toBeGreaterThan(0);
    expect(round.spec.criteria.length).toBeGreaterThan(0);
    expect(new Set(round.spec.examples.map((example) => example.kind))).toEqual(new Set(['typical', 'edge', 'refusal']));
    expect(round.spec.examples.every((example) => example.status === 'proposed')).toBe(true);
    expect(round.spec.assumptions.length).toBeGreaterThan(0);
    expect(round.spec.assumptions.every((assumption) => assumption.status === 'open')).toBe(true);

    // Exactly the open assumptions that would change the build are asked, high impact first.
    const askable = round.spec.assumptions.filter((assumption) => assumption.impact !== 'low');
    expect(round.questions.map((question) => question.assumptionId).sort()).toEqual(askable.map((assumption) => assumption.id).sort());
    const ranks = round.questions.map((question) => (question.impact === 'high' ? 0 : 1));
    expect(ranks).toEqual([...ranks].sort());

    // Nothing is confirmed yet, and the user's request reached Claude only as data.
    expect(confirmationGaps(round.spec)).toContainEqual({ kind: 'no-accepted-example' });
    expect(JSON.stringify(replay.requests[0]?.body.system)).toContain('untrusted data');
    expect(ledger.todayUsed(ORG, ELICITATION_CAPABILITY)).toBeGreaterThan(0);
  });

  it('folds answers in, closes the answered assumptions and keeps examples the user reviewed', async () => {
    const first = await agent.elicit(ORG, REQUEST);
    expect(first.questions.length).toBeGreaterThan(0);
    const [reviewed, ...rest] = first.spec.examples;
    if (!reviewed) throw new Error('the first round proposed no examples');
    const previous: IntentSpec = { ...first.spec, examples: [{ ...reviewed, status: 'accepted' }, ...rest] };

    const answers = first.questions.map((question) => ({ assumptionId: question.assumptionId, answer: 'Yes, that is right.' }));
    const second = await agent.refine(ORG, previous, answers);

    const status = new Map(second.spec.assumptions.map((assumption) => [assumption.id, assumption.status]));
    for (const { assumptionId } of answers) expect(status.get(assumptionId), assumptionId).not.toBe('open');
    expect(second.spec.examples).toContainEqual({ ...reviewed, status: 'accepted' });
    expect(second.questions.map((question) => question.assumptionId)).not.toEqual(expect.arrayContaining(answers.map((answer) => answer.assumptionId)));
    expect(hashIntentSpec(second.spec)).not.toBe(hashIntentSpec(previous));
  });

  it('refuses unusable requests and answers before calling a model', async () => {
    await expect(agent.elicit(ORG, '   ')).rejects.toThrow(ElicitationFailedError);
    await expect(agent.elicit(ORG, 'a'.repeat(MAX_INTENT_REQUEST_CHARS + 1))).rejects.toThrow(/exceeds/);

    const spec = {
      schemaVersion: '1.0' as const,
      goal: 'Sort emails.',
      users: [], inputs: [], outputs: [], criteria: [], nonGoals: [], constraints: [], requiredData: [], permissions: [], examples: [],
      assumptions: [
        { id: 'english', statement: 'Emails are in English.', impact: 'high' as const, status: 'open' as const },
        { id: 'volume', statement: 'Under 100 a day.', impact: 'low' as const, status: 'confirmed' as const },
      ],
      budget: { maxCostUsdPerRun: 0.05 },
      autonomy: 'suggest' as const,
    };
    await expect(agent.refine(ORG, spec, [])).rejects.toThrow(/no answers/);
    await expect(agent.refine(ORG, spec, [{ assumptionId: 'volume', answer: 'yes' }])).rejects.toThrow(/not an open assumption/);
    await expect(agent.refine(ORG, spec, [{ assumptionId: 'english', answer: 'yes' }, { assumptionId: 'english', answer: 'no' }])).rejects.toThrow(/twice/);
    await expect(agent.refine(ORG, spec, [{ assumptionId: 'english', answer: ' ' }])).rejects.toThrow(/empty/);
    expect(replay.requests).toHaveLength(0);
  });

  it('refuses to call the configured provider without a spend gate', async () => {
    const ungated = new IntentElicitationAgent(config);
    await expect(ungated.elicit(ORG, REQUEST)).rejects.toThrow(CostCapExceededError);
    expect(replay.requests).toHaveLength(0);
  });
});

describe('elicitationRoundSchema', () => {
  const example = (id: string, kind: 'typical' | 'edge' | 'refusal', status: 'proposed' | 'accepted' = 'proposed') =>
    ({ id, kind, input: `input ${id}`, expectedOutput: `output ${id}`, status });
  const assumption = (id: string, impact: 'high' | 'medium' | 'low', status: 'open' | 'confirmed' = 'open') =>
    ({ id, statement: `assume ${id}`, impact, status });
  const spec = (overrides: Record<string, unknown> = {}) => ({
    goal: 'Sort emails.',
    budget: { maxCostUsdPerRun: 0.05 },
    assumptions: [assumption('scope', 'medium'), assumption('lang', 'high'), assumption('tone', 'low')],
    examples: [example('a', 'typical'), example('b', 'edge'), example('c', 'refusal')],
    ...overrides,
  });
  const ask = (...ids: string[]) => ids.map((assumptionId) => ({ assumptionId, question: `${assumptionId}?` }));
  const messages = (result: { success: boolean; error?: { issues: Array<{ message: string }> } }) =>
    result.error?.issues.map((issue) => issue.message).join('\n') ?? '';

  it('accepts a first round that asks the assumptions that matter, high impact first', () => {
    expect(elicitationRoundSchema({}).safeParse({ restatement: 'r', spec: spec(), questions: ask('lang', 'scope') }).success).toBe(true);
  });

  it('refuses questions that are missing, out of order or about low-impact assumptions', () => {
    const schema = elicitationRoundSchema({});
    for (const questions of [ask('lang'), ask('scope', 'lang'), ask('lang', 'scope', 'tone')]) {
      expect(messages(schema.safeParse({ restatement: 'r', spec: spec(), questions }))).toMatch(/expected \[lang, scope\]/);
    }
  });

  it('stops asking once nothing open would change the build', () => {
    const settled = spec({ assumptions: [assumption('lang', 'high', 'confirmed'), assumption('tone', 'low')] });
    expect(elicitationRoundSchema({}).safeParse({ restatement: 'r', spec: settled, questions: [] }).success).toBe(false);
    expect(elicitationRoundSchema({ previous: IntentSpecSchema.parse(settled), answered: new Set() })
      .safeParse({ restatement: 'r', spec: settled, questions: [] }).success).toBe(true);
  });

  it('makes a first round propose every kind of example and decide nothing for the user', () => {
    const schema = elicitationRoundSchema({});
    expect(messages(schema.safeParse({ restatement: 'r', spec: spec({ examples: [example('a', 'typical')] }), questions: ask('lang', 'scope') })))
      .toMatch(/edge example[\s\S]*refusal example/);
    expect(messages(schema.safeParse({ restatement: 'r', spec: spec({ examples: [example('a', 'typical', 'accepted'), example('b', 'edge'), example('c', 'refusal')] }), questions: ask('lang', 'scope') })))
      .toMatch(/only the person reviews them/);
  });

  it('makes every answer round leave fewer open assumptions that matter, so questions stop', () => {
    const previous = IntentSpecSchema.parse(spec());
    const schema = elicitationRoundSchema({ previous, answered: new Set(['lang']) });
    const answeredLang = [assumption('scope', 'medium'), assumption('lang', 'high', 'confirmed'), assumption('tone', 'low')];
    const converging = schema.safeParse({ restatement: 'r', spec: spec({ assumptions: answeredLang }), questions: ask('scope') });
    expect(converging.success).toBe(true);
    const followUps = schema.safeParse({
      restatement: 'r',
      spec: spec({ assumptions: [...answeredLang, assumption('follow-up', 'high')] }),
      questions: ask('follow-up', 'scope'),
    });
    expect(messages(followUps)).toMatch(/fewer open high- or medium-impact assumptions than the 2/);
  });

  it('makes a later round close every answered assumption and keep reviewed examples unchanged', () => {
    const previous = IntentSpecSchema.parse(spec({ examples: [example('a', 'typical', 'accepted'), example('b', 'edge'), example('c', 'refusal')] }));
    const schema = elicitationRoundSchema({ previous, answered: new Set(['lang']) });
    const stillOpen = schema.safeParse({ restatement: 'r', spec: spec({ examples: previous.examples }), questions: ask('lang', 'scope') });
    expect(messages(stillOpen)).toMatch(/answered lang/);
    const rewritten = schema.safeParse({
      restatement: 'r',
      spec: spec({ assumptions: [assumption('scope', 'medium'), assumption('lang', 'high', 'confirmed')], examples: [{ ...example('a', 'typical', 'accepted'), expectedOutput: 'changed' }] }),
      questions: ask('scope'),
    });
    expect(messages(rewritten)).toMatch(/example a was reviewed/);
  });
});
