import { describe, expect, it } from 'vitest';
import { casesFromIntent, IntentPlanSchema } from './intent-plan.js';
import { IntentSpecSchema } from './intent-spec.js';
import { manifestFromIntentPlan } from './manifest-draft.js';
import { BUILTIN_TOOL_SPECS } from './builtin-tools.js';
import { ManifestSchema } from './validation.js';

const spec = (examples: unknown[]) => IntentSpecSchema.parse({ goal: 'Tag reviews.', budget: { maxCostUsdPerRun: 0.01 }, examples });
const example = (id: string, status: string, extra: Record<string, unknown> = {}) =>
  ({ id, kind: 'typical', input: `in ${id}`, expectedOutput: `out ${id}`, status, ...extra });

describe('casesFromIntent', () => {
  it('uses accepted and corrected examples only, the correction replacing the expected output', () => {
    const { devCases, sealedCases } = casesFromIntent(spec([
      example('a', 'accepted'),
      example('b', 'corrected', { correction: 'fixed b' }),
      example('c', 'rejected'),
      example('d', 'proposed'),
    ]));
    const all = [...devCases, ...sealedCases];
    expect(all.map((testCase) => testCase.exampleId).sort()).toEqual(['a', 'b']);
    expect(all.find((testCase) => testCase.exampleId === 'b')?.expected).toBe('fixed b');
  });

  it('seals every third case in id order, and at least one once there are two', () => {
    const ids = ['f', 'a', 'e', 'b', 'd', 'c'];
    const { devCases, sealedCases } = casesFromIntent(spec(ids.map((id) => example(id, 'accepted'))));
    expect(sealedCases.map((testCase) => testCase.exampleId)).toEqual(['c', 'f']);
    expect(devCases.map((testCase) => testCase.exampleId)).toEqual(['a', 'b', 'd', 'e']);
    expect(casesFromIntent(spec([example('a', 'accepted'), example('b', 'accepted')])).sealedCases.map((testCase) => testCase.exampleId)).toEqual(['b']);
    expect(casesFromIntent(spec([example('a', 'accepted')]))).toEqual({ devCases: [expect.objectContaining({ exampleId: 'a' })], sealedCases: [] });
  });
});

describe('IntentPlanSchema', () => {
  const node = (id: string) => ({ id, name: id, description: '', goal: `do ${id}`, suggestedPrompt: '' });
  const plan = (overrides: Record<string, unknown>) => ({
    intentId: 'i', intentSeq: 3, intentHash: 'a'.repeat(64),
    nodes: [node('one')], edges: [], splitReasons: {}, devCases: [], sealedCases: [], grantRequests: [],
    ...overrides,
  });

  it('accepts a single agent with no split reasons', () => {
    expect(IntentPlanSchema.safeParse(plan({})).success).toBe(true);
  });

  it('requires a reason for every agent beyond the first', () => {
    expect(IntentPlanSchema.safeParse(plan({ nodes: [node('one'), node('two')] })).success).toBe(false);
    expect(IntentPlanSchema.safeParse(plan({ nodes: [node('one'), node('two')], splitReasons: { two: 'needs write access the reader must not have' } })).success).toBe(true);
    expect(IntentPlanSchema.safeParse(plan({ splitReasons: { ghost: 'x' } })).success).toBe(false);
  });

  it('refuses a case that is both dev and sealed, and a cyclic graph', () => {
    const testCase = { exampleId: 'a', kind: 'typical', input: 'x', expected: 'y' };
    expect(IntentPlanSchema.safeParse(plan({ devCases: [testCase], sealedCases: [testCase] })).success).toBe(false);
    expect(IntentPlanSchema.safeParse(plan({
      nodes: [node('one'), node('two')],
      splitReasons: { two: 'r' },
      edges: [{ from: 'one', to: 'two', mapping: {} }, { from: 'two', to: 'one', mapping: {} }],
    })).success).toBe(false);
  });
});

describe('manifestFromIntentPlan', () => {
  const now = '2026-12-11T00:00:00.000Z';
  const node = (id: string) => ({ id, name: id, description: `d ${id}`, goal: `do ${id}`, suggestedPrompt: `You ${id}.` });
  const plan = IntentPlanSchema.parse({
    intentId: 'i', intentSeq: 3, intentHash: 'a'.repeat(64),
    nodes: [node('read'), node('tag')], edges: [{ from: 'read', to: 'tag', mapping: {} }], splitReasons: { tag: 'needs write access' },
    devCases: [], sealedCases: [], grantRequests: [],
  });
  const spec = IntentSpecSchema.parse({
    goal: 'Tag reviews.', budget: { maxCostUsdPerRun: 0.01 },
    criteria: [{ id: 'c', given: 'a review', when: 'tagged', then: 'one tag' }],
    nonGoals: ['Reply to the reviewer.'],
  });

  it('builds a valid manifest that evaluates on the dev cases only and records the intent version', () => {
    const manifest = manifestFromIntentPlan(plan, spec, { capabilityId: 'cap', id: 'cap-v1', devDatasetId: 'dev', now });
    expect(ManifestSchema.safeParse(manifest).success).toBe(true);
    expect(manifest.nodes.map((n) => [n.id, n.manifest.prompt.systemPrompt])).toEqual([['read', 'You read.'], ['tag', 'You tag.']]);
    expect(manifest.edges).toEqual(plan.edges);
    expect(manifest.evaluation.datasets).toEqual(['dev']);
    // Judged on the intent itself: its goal, criteria and non-goals ride along in the metadata.
    expect(manifest.evaluation).toMatchObject({ scorers: ['intent-fidelity'], primaryScorer: 'intent-fidelity' });
    expect(manifest.metadata).toEqual({
      capabilityId: 'cap', goal: 'Tag reviews.',
      acceptanceCriteria: ['Given a review, when tagged, then one tag.'],
      nonGoals: ['Reply to the reviewer.'],
      intent: { id: 'i', seq: 3, hash: 'a'.repeat(64) },
    });
    expect(manifestFromIntentPlan(plan, spec, { capabilityId: 'cap', id: 'cap-v1', devDatasetId: null, now }).evaluation.datasets).toEqual([]);
    expect(manifest.nodes.every((n) => n.manifest.tools.length === 0)).toBe(true);
  });

  it('declares on every agent each catalog tool the plan asks to execute, and nothing else', () => {
    const asking = IntentPlanSchema.parse({
      ...plan,
      grantRequests: [
        { resource: 'knowledge.search', access: 'execute', reason: 'look up policies' },
        { resource: 'knowledge.search', access: 'execute', reason: 'twice' },
        { resource: 'knowledge.read', access: 'read', reason: 'reading is not calling' },
        { resource: 'crm.export', access: 'execute', reason: 'not a catalog tool' },
      ],
    });
    const manifest = manifestFromIntentPlan(asking, spec, { capabilityId: 'cap', id: 'cap-v1', devDatasetId: null, now });
    expect(ManifestSchema.safeParse(manifest).success).toBe(true);
    expect(manifest.nodes.map((n) => n.manifest.tools.map((tool) => tool.name))).toEqual([['knowledge.search'], ['knowledge.search']]);
    expect(manifest.nodes[0]?.manifest.tools[0]).toEqual(BUILTIN_TOOL_SPECS['knowledge.search']);
  });
});
