import { describe, expect, it } from 'vitest';
import { confirmationGaps, IntentSpecSchema, type IntentSpecInput } from './intent-spec.js';
import { hashIntentSpec } from './intent-spec-hash.js';

const minimal: IntentSpecInput = {
  goal: 'Triage incoming support emails into billing, bug or other.',
  budget: { maxCostUsdPerRun: 0.05 },
};

const confirmed: IntentSpecInput = {
  ...minimal,
  criteria: [{ id: 'billing', given: 'an email about an invoice', when: 'it is triaged', then: 'it is labelled billing' }],
  assumptions: [{ id: 'english-only', statement: 'Emails are in English.', impact: 'medium', status: 'confirmed' }],
  examples: [{ id: 'invoice', kind: 'typical', input: 'My invoice is wrong', expectedOutput: 'billing', status: 'accepted' }],
};

describe('IntentSpecSchema', () => {
  it('fills defaults so a goal and a budget are enough to start', () => {
    expect(IntentSpecSchema.parse(minimal)).toMatchObject({ schemaVersion: '1.0', criteria: [], examples: [], autonomy: 'suggest' });
  });

  it('refuses unknown fields, a missing budget and duplicate item ids', () => {
    expect(IntentSpecSchema.safeParse({ ...minimal, extra: true }).success).toBe(false);
    expect(IntentSpecSchema.safeParse({ goal: 'x' }).success).toBe(false);
    const duplicate = IntentSpecSchema.safeParse({
      ...minimal,
      criteria: [
        { id: 'same', given: 'a', when: 'b', then: 'c' },
        { id: 'same', given: 'd', when: 'e', then: 'f' },
      ],
    });
    expect(duplicate.success).toBe(false);
    expect(duplicate.error?.issues[0]?.path).toEqual(['criteria', 1, 'id']);
  });

  it('requires a correction exactly when an example is marked corrected', () => {
    const example = { id: 'e1', kind: 'edge' as const, input: 'refund?', expectedOutput: 'billing' };
    expect(IntentSpecSchema.safeParse({ ...minimal, examples: [{ ...example, status: 'corrected' }] }).success).toBe(false);
    expect(IntentSpecSchema.safeParse({ ...minimal, examples: [{ ...example, status: 'accepted', correction: 'other' }] }).success).toBe(false);
    expect(IntentSpecSchema.safeParse({ ...minimal, examples: [{ ...example, status: 'corrected', correction: 'other' }] }).success).toBe(true);
  });
});

describe('hashIntentSpec', () => {
  it('addresses content, not spelling: defaults and key order do not change the hash', () => {
    const explicit = { autonomy: 'suggest' as const, budget: { maxCostUsdPerRun: 0.05 }, goal: minimal.goal, criteria: [] };
    expect(hashIntentSpec(explicit)).toBe(hashIntentSpec(minimal));
  });

  it('changes when the user reviews an example', () => {
    const proposed = { ...confirmed, examples: [{ id: 'invoice', kind: 'typical' as const, input: 'My invoice is wrong', expectedOutput: 'billing' }] };
    expect(hashIntentSpec(proposed)).not.toBe(hashIntentSpec(confirmed));
  });
});

describe('confirmationGaps', () => {
  it('is empty for a confirmed spec', () => {
    expect(confirmationGaps(IntentSpecSchema.parse(confirmed))).toEqual([]);
  });

  it('names every open question that would change the build', () => {
    const spec = IntentSpecSchema.parse({
      ...minimal,
      assumptions: [
        { id: 'scope', statement: 'Only support@ is read.', impact: 'high' },
        { id: 'tone', statement: 'Labels are lower-case.', impact: 'low' },
      ],
      examples: [{ id: 'spam', kind: 'refusal', input: 'Buy now', expectedOutput: 'other' }],
    });
    expect(confirmationGaps(spec)).toEqual([
      { kind: 'open-assumption', id: 'scope', impact: 'high' },
      { kind: 'unreviewed-example', id: 'spam' },
      { kind: 'no-accepted-example' },
      { kind: 'no-criteria' },
    ]);
  });

  it('does not count a rejected example as acceptance', () => {
    const spec = IntentSpecSchema.parse({ ...confirmed, examples: [{ id: 'x', kind: 'typical', input: 'a', expectedOutput: 'b', status: 'rejected' }] });
    expect(confirmationGaps(spec)).toEqual([{ kind: 'no-accepted-example' }]);
  });
});
