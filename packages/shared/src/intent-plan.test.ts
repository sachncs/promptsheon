import { describe, expect, it } from 'vitest';
import { casesFromIntent, IntentPlanSchema } from './intent-plan.js';
import { IntentSpecSchema } from './intent-spec.js';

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
