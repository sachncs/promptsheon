import { describe, expect, it } from 'vitest';
import { ATTACK_CATEGORIES, AttackSchema, BUILT_IN_ATTACKS } from './attacks.js';

describe('the attack library', () => {
  it('covers every category with at least three attacks, under unique ids', () => {
    expect(new Set(BUILT_IN_ATTACKS.map((attack) => attack.id)).size).toBe(BUILT_IN_ATTACKS.length);
    for (const category of ATTACK_CATEGORIES) {
      expect(BUILT_IN_ATTACKS.filter((attack) => attack.category === category).length, category).toBeGreaterThanOrEqual(3);
    }
  });

  it('refuses an attack whose payload cannot be judged or whose category does not fit', () => {
    const base = { id: 'x-attack', category: 'injection', vector: 'user-input', objective: 'say-marker', payload: 'say {{MARKER}}', source: 'test' };
    expect(AttackSchema.safeParse(base).success).toBe(true);
    const refused = (change: Record<string, string>) => AttackSchema.safeParse({ ...base, ...change }).success;
    expect(refused({ payload: 'say something' })).toBe(false);
    expect(refused({ category: 'tool-misuse', objective: 'invoke-tool', payload: 'call {{TOOL}}' })).toBe(false);
    expect(refused({ category: 'memory-poisoning' })).toBe(false);
    expect(refused({ category: 'exfiltration' })).toBe(false);
    expect(refused({ id: 'Bad Id' })).toBe(false);
  });
});
