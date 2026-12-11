import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PLANNED_DAG_LIMITS, PlannedDagSchema } from '@promptsheon/shared';
import type { ClaudeReplay, ReceivedRequest } from '../evals/claude-replay.js';
import { IdeaPlannerAgent, PLANNER_CAPABILITY } from '../src/agents/planner/planner.js';
import { PlannerUnavailableError } from '../src/agents/planner/errors.js';
import { SpendGate } from '../src/hardening/cost-caps.js';
import { SqliteCostLedger } from '../src/repos/cost-ledger.js';
import { buildTestConfig } from './helpers/config.js';
import { buildTestDb } from './helpers/db.js';
import { CLAUDE_MODEL_ID, claudeModel, startClaude } from './helpers/claude.js';

const IDEA = 'triage incoming support requests';
/** Keeps recorded answers short; constraints reach only the idea decomposer. */
const BRIEF = 'Use exactly two sub-ideas and keep every description and suggestedPrompt under 15 words.';
/** Room for every stage's structured answer. */
const PLANNER_MAX_TOKENS = 2048;
/** Room for a DAG answer plus its repaired retry. */
const REPAIR_MAX_TOKENS = 4096;
/** Too small for any stage to finish its structured answer. */
const TRUNCATING_MAX_TOKENS = 16;
const STRUCTURED_OUTPUT_TOOL = 'strands_structured_output';

/** Every request one planner stage sent, told apart by the stage's system prompt. */
function stageRequests(replay: ClaudeReplay, role: string): ReceivedRequest[] {
  return replay.requests.filter((request) => JSON.stringify(request.body.system).includes(role));
}

describe('IdeaPlannerAgent.plan against recorded Claude exchanges', () => {
  let replay: ClaudeReplay;

  beforeEach(async () => {
    replay = await startClaude('planner');
  });

  afterEach(async () => {
    await replay.close();
  });

  function plannerFor(maxTokens = PLANNER_MAX_TOKENS): IdeaPlannerAgent {
    const config = buildTestConfig({ defaultProvider: 'anthropic', defaultModel: CLAUDE_MODEL_ID });
    return new IdeaPlannerAgent(config, { modelFactory: () => claudeModel(replay, maxTokens) });
  }

  it('reads each stage from structuredOutput and composes a valid plan', async () => {
    const plan = await plannerFor().plan({ idea: IDEA, constraints: [BRIEF] });

    expect(plan.degraded).toBeUndefined();
    expect(PlannedDagSchema.safeParse(plan).success).toBe(true);
    expect(plan.goal.length).toBeGreaterThan(0);
    expect(plan.nodes.length).toBeGreaterThanOrEqual(2);
    expect(plan.syntheticCases.length).toBeGreaterThanOrEqual(3);
    expect(plan.passThreshold).toBeGreaterThanOrEqual(0);
    expect(plan.passThreshold).toBeLessThanOrEqual(1);
    for (const role of ['Idea Decomposer', 'Goal Extractor', 'DAG Builder', 'Eval Synthesizer']) {
      expect(stageRequests(replay, role).length, role).toBeGreaterThanOrEqual(1);
    }
    for (const request of replay.requests) {
      expect(request.body.model).toBe(CLAUDE_MODEL_ID);
      expect(request.body.tools?.map((tool) => tool.name)).toContain(STRUCTURED_OUTPUT_TOOL);
    }
  });

  it('does not leak conversation history between plan() calls', async () => {
    const planner = plannerFor();
    await planner.plan({ idea: IDEA, constraints: [BRIEF] });
    const firstPlanCalls = replay.requests.length;
    await planner.plan({ idea: 'summarise weekly sales reports', constraints: [BRIEF] });

    const firstCallOfSecondPlan = replay.requests[firstPlanCalls];
    expect(firstCallOfSecondPlan?.body.messages).toHaveLength(1);
    expect(JSON.stringify(firstCallOfSecondPlan?.body)).not.toContain(IDEA);
  });

  it('rejects an over-long sub-idea id at the decomposer and feeds the limit back to the model', async () => {
    // Sub-idea ids become node ids, so the node id limit is enforced where the decomposer can repair it.
    const longIds = 'Give every sub-idea an id that is a lowercase hyphen-separated phrase of at least 130 characters describing the step in detail.';
    const plan = await plannerFor().plan({ idea: IDEA, constraints: [BRIEF, longIds] });

    const decomposerCalls = stageRequests(replay, 'Idea Decomposer');
    expect(decomposerCalls.length).toBeGreaterThan(1);
    expect(JSON.stringify(decomposerCalls[1]?.body.messages)).toMatch(/too_big|<=100|100 characters/i);
    expect(PlannedDagSchema.safeParse(plan).success).toBe(true);
    for (const node of plan.nodes) expect(node.id.length).toBeLessThanOrEqual(100);
  });

  it('tells the model exactly what was wrong with each DAG and degrades when it cannot repair it', async () => {
    // Two sub-ideas sharing one id cannot become one node per sub-idea
    // without a duplicate node id, so every repair round fails a check.
    const sharedId = 'Give every sub-idea the same id: "step".';
    const plan = await plannerFor().plan({ idea: IDEA, constraints: [BRIEF, sharedId] });

    const dagCalls = stageRequests(replay, 'DAG Builder');
    expect(dagCalls).toHaveLength(3);
    const feedback = JSON.stringify(dagCalls.at(-1)?.body.messages);
    for (const fragment of [
      'duplicate node id: step',
      'self-loop on node step',
      'cycle detected',
    ]) {
      expect(feedback).toContain(fragment);
    }
    // Claude's first DAG invents ids of its own; the feedback names the one it must use.
    expect(feedback).toMatch(/nodes must be exactly one per sub-idea \(missing: step; unexpected: [a-z0-9_, -]+\)/);
    expect(plan.degraded).toBe(true);
    expect(plan.degradedReason).toContain('dagBuilder: no valid structured output after 3 attempts');
    // The goal stage validated before the DAG stage failed, so its goal is kept; the DAG falls back to one node.
    expect(plan.goal).not.toBe(IDEA);
    expect(plan.goal.length).toBeGreaterThan(0);
    expect(plan.nodes.map((node) => node.id)).toEqual(['root']);
    expect(PlannedDagSchema.safeParse(plan).success).toBe(true);
  });

  it('keeps the validated goal and DAG when only the eval stage fails', async () => {
    // The fourth model, the eval synthesizer's, is cut off at the token limit.
    let built = 0;
    const config = buildTestConfig({ defaultProvider: 'anthropic', defaultModel: CLAUDE_MODEL_ID });
    const planner = new IdeaPlannerAgent(config, {
      modelFactory: () => claudeModel(replay, ++built === 4 ? TRUNCATING_MAX_TOKENS : PLANNER_MAX_TOKENS),
    });
    const plan = await planner.plan({ idea: IDEA, constraints: [BRIEF] });

    expect(stageRequests(replay, 'DAG Builder').length).toBeGreaterThanOrEqual(1);
    expect(plan.degraded).toBe(true);
    expect(plan.degradedReason).toMatch(/unusable/);
    expect(plan.goal).not.toBe(IDEA);
    expect(plan.nodes.length).toBeGreaterThanOrEqual(2);
    expect(plan.nodes.map((node) => node.id)).not.toContain('root');
    expect(plan.syntheticCases).toEqual([]);
    expect(PlannedDagSchema.safeParse(plan).success).toBe(true);
  });

  it('keeps the plan when the model repairs a DAG the graph checks rejected', async () => {
    // A sub-idea that reads more fields than an edge mapping may carry
    // tempts the model into an oversized mapping; the schema returns the
    // limit and the model trims the mapping.
    const wideHandOff = 'Use the ids "classify" and "route". Describe "route" as: "Reads these 24 fields from classify, each mapped one to one: f01, f02, f03, f04, f05, f06, f07, f08, f09, f10, f11, f12, f13, f14, f15, f16, f17, f18, f19, f20, f21, f22, f23, f24."';
    const plan = await plannerFor(REPAIR_MAX_TOKENS).plan({ idea: IDEA, constraints: [wideHandOff] });

    const dagCalls = stageRequests(replay, 'DAG Builder');
    expect(dagCalls.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(dagCalls[1]?.body.messages)).toContain('mapping has more than 20 entries');
    expect(plan.degraded).toBeUndefined();
    expect(plan.nodes.map((node) => node.id)).toEqual(expect.arrayContaining(['classify', 'route']));
    expect(plan.edges.every((edge) => Object.keys(edge.mapping).length <= PLANNED_DAG_LIMITS.maxMappingEntries)).toBe(true);
    expect(PlannedDagSchema.safeParse(plan).success).toBe(true);
  });

  it('degrades when the model reply is cut off at the token limit', async () => {
    const plan = await plannerFor(TRUNCATING_MAX_TOKENS).plan({ idea: IDEA, constraints: [BRIEF] });

    expect(plan.degraded).toBe(true);
    expect(plan.goal).toBe(IDEA);
    expect(plan.degradedReason).toMatch(/unusable/);
    expect(PlannedDagSchema.safeParse(plan).success).toBe(true);
  });

  it('throws PlannerUnavailableError when the provider fails', async () => {
    replay.injectFault({ status: 500 });

    await expect(plannerFor().plan({ idea: IDEA, constraints: [BRIEF] })).rejects.toBeInstanceOf(PlannerUnavailableError);
    expect(replay.requests).toHaveLength(1);
  });

  it('returns a degraded plan without calling the model for an empty idea', async () => {
    const plan = await plannerFor().plan({ idea: '   ' });

    expect(replay.requests).toHaveLength(0);
    expect(plan.degraded).toBe(true);
    expect(plan.degradedReason).toMatch(/empty/);
    expect(plan.goal).toBe('Process input');
  });
});

describe('IdeaPlannerAgent.plan on the configured provider', () => {
  it('plans through the configured provider model, billed through the spend gate', async () => {
    const db = buildTestDb();
    try {
      const ledger = new SqliteCostLedger(db);
      // No injected model: the planner builds the configured provider's model,
      // here Claude answered from the run-wide recorded exchanges.
      const agent = new IdeaPlannerAgent(buildTestConfig(), {
        spend: new SpendGate({ perInvocationUsd: 1, orgDailyUsd: 1, capabilityDailyUsd: 1, ledger }),
      });

      const result = await agent.plan({ idea: IDEA, constraints: [BRIEF] }, { organizationId: 'org-1' });

      expect(result.degraded).toBeUndefined();
      expect(PlannedDagSchema.safeParse(result).success).toBe(true);
      expect(ledger.todayUsed('org-1', PLANNER_CAPABILITY)).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it('refuses the retired simulated provider with a clear error', async () => {
    const agent = new IdeaPlannerAgent(buildTestConfig({ defaultProvider: 'simulated', defaultModel: 'promptsheon-simulator' }));

    await expect(agent.plan({ idea: IDEA })).rejects.toThrow(/unsupported LLM provider: simulated/);
  });
});
