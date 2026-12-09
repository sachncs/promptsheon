import { describe, it, expect } from 'vitest';
import { IdeaPlannerAgent } from '../src/agents/planner/planner.js';
import { PlannerUnavailableError } from '../src/agents/planner/errors.js';
import { PlannedDagSchema } from '@promptsheon/shared';
import { buildTestConfig } from './helpers/config.js';
import {
  ScriptedModel,
  errorTurn,
  structuredOutputTurn,
  textTurn,
  type ScriptedTurn,
} from './helpers/scripted-model.js';

const IDEA = 'triage incoming support requests';

const decomposition = {
  subIdeas: [
    { id: 'classify', name: 'Classify', description: 'tag the request', suggestedPrompt: 'classify it' },
    { id: 'route', name: 'Route', description: 'pick a queue', suggestedPrompt: 'route it' },
  ],
  goalCandidate: 'Route every request to the right queue',
};
const goal = { goal: 'Route 95% of requests to the correct queue', acceptanceCriteria: ['correct queue chosen'] };
const dagNode = (id: string) => ({ id, name: id, description: '', goal: `do ${id}`, suggestedPrompt: 'p' });
const dag = {
  nodes: [dagNode('classify'), dagNode('route')],
  edges: [{ from: 'classify', to: 'route', mapping: { label: 'input' } }],
};
const evalSuite = {
  syntheticCases: [1, 2, 3].map((n) => ({ input: `in${n}`, expected: `out${n}` })),
  passThreshold: 0.8,
};

function happyScript(overrides: { dag?: Record<string, unknown> } = {}): ScriptedTurn[] {
  return [
    structuredOutputTurn(decomposition),
    structuredOutputTurn(goal),
    structuredOutputTurn(overrides.dag ?? dag),
    structuredOutputTurn(evalSuite),
  ];
}

function plannerFor(model: ScriptedModel): IdeaPlannerAgent {
  return new IdeaPlannerAgent(buildTestConfig({ defaultProvider: 'openai' }), { modelFactory: () => model });
}

describe('IdeaPlannerAgent.plan with a real model pipeline', () => {
  it('reads each stage from structuredOutput and composes a valid plan', async () => {
    const model = new ScriptedModel(happyScript());
    const plan = await plannerFor(model).plan({ idea: IDEA });

    expect(plan.degraded).toBeUndefined();
    expect(plan.goal).toBe(goal.goal);
    expect(plan.nodes.map((n) => n.id)).toEqual(['classify', 'route']);
    expect(plan.edges).toEqual(dag.edges);
    expect(plan.syntheticCases).toHaveLength(3);
    expect(plan.passThreshold).toBe(0.8);
    expect(PlannedDagSchema.safeParse(plan).success).toBe(true);
    expect(model.remainingTurns).toBe(0);
  });

  it('does not leak conversation history between plan() calls', async () => {
    const model = new ScriptedModel([...happyScript(), ...happyScript()]);
    const planner = plannerFor(model);
    await planner.plan({ idea: IDEA });
    await planner.plan({ idea: 'second idea' });

    const firstCallOfSecondPlan = model.calls[4];
    expect(firstCallOfSecondPlan?.messages).toHaveLength(1);
    expect(JSON.stringify(firstCallOfSecondPlan?.messages)).not.toContain(IDEA);
  });

  const malformedDags: Array<[string, Record<string, unknown>, string]> = [
    ['an edge to an unknown node', { nodes: dag.nodes, edges: [{ from: 'classify', to: 'ghost', mapping: {} }] }, 'missing target ghost'],
    ['a self-loop', { nodes: dag.nodes, edges: [{ from: 'route', to: 'route', mapping: {} }] }, 'self-loop'],
    ['a cycle', { nodes: dag.nodes, edges: [{ from: 'classify', to: 'route', mapping: {} }, { from: 'route', to: 'classify', mapping: {} }] }, 'cycle'],
    ['duplicate node ids', { nodes: [dagNode('classify'), dagNode('route'), dagNode('classify')], edges: [] }, 'duplicate'],
    ['more nodes than the cap', { nodes: Array.from({ length: 8 }, (_, i) => dagNode(`n${i}`)), edges: [] }, 'too_big'],
    ['too many edges', { nodes: dag.nodes, edges: Array.from({ length: 22 }, () => ({ from: 'classify', to: 'route', mapping: {} })) }, 'too_big'],
  ];
  it.each(malformedDags)('degrades with a reason when the DAG has %s', async (_name, badDag, fragment) => {
    // The SDK feeds validation errors back to the model; the planner caps the
    // stage at three model calls, so three bad answers exhaust it.
    const model = new ScriptedModel([
      structuredOutputTurn(decomposition),
      structuredOutputTurn(goal),
      structuredOutputTurn(badDag),
      structuredOutputTurn(badDag),
      structuredOutputTurn(badDag),
    ]);
    const plan = await plannerFor(model).plan({ idea: IDEA });

    expect(plan.degraded).toBe(true);
    expect(plan.degradedReason).toContain('dagBuilder: no valid structured output after 3 attempts');
    // The model was told exactly what was wrong so it could repair its answer.
    expect(JSON.stringify(model.calls[3]?.messages)).toContain(fragment);
    expect(model.calls).toHaveLength(2 + 3);
    expect(plan.goal).toBe(IDEA);
    expect(plan.nodes).toHaveLength(1);
    expect(PlannedDagSchema.safeParse(plan).success).toBe(true);
  });

  it('asks the model to repair DAG nodes that differ from the sub-ideas, and degrades only when it cannot', async () => {
    const wrongNodes = { nodes: [dagNode('classify'), dagNode('invented')], edges: [] };
    const model = new ScriptedModel([
      structuredOutputTurn(decomposition),
      structuredOutputTurn(goal),
      structuredOutputTurn(wrongNodes),
      structuredOutputTurn(wrongNodes),
      structuredOutputTurn(wrongNodes),
    ]);
    const plan = await plannerFor(model).plan({ idea: IDEA });

    expect(JSON.stringify(model.calls[3]?.messages)).toContain('missing: route; unexpected: invented');
    expect(plan.degraded).toBe(true);
    expect(plan.degradedReason).toContain('dagBuilder: no valid structured output after 3 attempts');
  });

  it('keeps the plan when the model repairs mismatched DAG nodes', async () => {
    const wrongNodes = { nodes: [dagNode('classify'), dagNode('invented')], edges: [] };
    const model = new ScriptedModel([
      structuredOutputTurn(decomposition),
      structuredOutputTurn(goal),
      structuredOutputTurn(wrongNodes),
      structuredOutputTurn(dag),
      structuredOutputTurn(evalSuite),
    ]);
    const plan = await plannerFor(model).plan({ idea: IDEA });

    expect(plan.degraded).toBeFalsy();
    expect(plan.nodes.map((node) => node.id).sort()).toEqual(['classify', 'route']);
  });

  it('degrades when the model answers with plain text instead of structured output', async () => {
    const model = new ScriptedModel([textTurn('{"subIdeas": []}'), textTurn('still text'), textTurn('and again')]);
    const plan = await plannerFor(model).plan({ idea: IDEA });

    expect(plan.degraded).toBe(true);
    expect(plan.goal).toBe(IDEA);
    expect(plan.degradedReason).toMatch(/unusable/);
  });

  it('degrades when the model output violates a stage schema', async () => {
    const tooFew = { subIdeas: [decomposition.subIdeas[0]], goalCandidate: 'g' };
    const model = new ScriptedModel([structuredOutputTurn(tooFew), structuredOutputTurn(tooFew), structuredOutputTurn(tooFew)]);
    const plan = await plannerFor(model).plan({ idea: IDEA });

    expect(plan.degraded).toBe(true);
  });

  it('throws PlannerUnavailableError when the provider fails', async () => {
    const model = new ScriptedModel([errorTurn(Object.assign(new Error('503 upstream down'), { status: 503 }))]);

    await expect(plannerFor(model).plan({ idea: IDEA })).rejects.toBeInstanceOf(PlannerUnavailableError);
  });

  it('returns a degraded plan without calling the model for an empty idea', async () => {
    const model = new ScriptedModel([]);
    const plan = await plannerFor(model).plan({ idea: '   ' });

    expect(model.calls).toHaveLength(0);
    expect(plan.degraded).toBe(true);
    expect(plan.degradedReason).toMatch(/empty/);
    expect(plan.goal).toBe('Process input');
  });
});

describe('IdeaPlannerAgent.plan in simulator mode', () => {
  it('builds a useful deterministic plan without a provider key', async () => {
    const agent = new IdeaPlannerAgent(buildTestConfig());
    const result = await agent.plan({ idea: IDEA });

    expect(result.nodes.map((node) => node.id)).toEqual(['understand', 'execute', 'review']);
    expect(result.edges).toHaveLength(2);
    expect(result.syntheticCases).toHaveLength(3);
    expect(result.passThreshold).toBe(0.7);
    expect(result.degraded).toBeUndefined();
    expect(PlannedDagSchema.safeParse(result).success).toBe(true);
  });
});
