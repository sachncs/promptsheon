import { describe, expect, it } from 'vitest';
import { GuardrailSpecSchema } from './validation.js';
import { validateRegexPattern } from './regex-safety.js';

describe('GuardrailSpecSchema', () => {
  it('accepts a safe regex guardrail', () => {
    expect(GuardrailSpecSchema.safeParse({ type: 'regex', config: { pattern: '^foo\\d+$' } }).success).toBe(true);
  });

  it.each([['(', 'invalid'], ['(a+)+$', 'catastrophic'], ['(a|b)*c', 'alternation']])(
    'rejects regex pattern %s (%s)',
    (pattern) => {
      const r = GuardrailSpecSchema.safeParse({ type: 'regex', config: { pattern } });
      expect(r.success).toBe(false);
      if (!r.success) expect(r.error.issues[0]?.path).toEqual(['config', 'pattern']);
    },
  );

  it('rejects a regex guardrail without a string pattern', () => {
    expect(GuardrailSpecSchema.safeParse({ type: 'regex', config: {} }).success).toBe(false);
  });

  it('rejects llm-judge in block mode but allows warn', () => {
    const blocked = GuardrailSpecSchema.safeParse({ type: 'llm-judge', config: {} });
    expect(blocked.success).toBe(false);
    if (!blocked.success) expect(blocked.error.issues[0]?.path).toEqual(['onFailure']);
    expect(GuardrailSpecSchema.safeParse({ type: 'llm-judge', config: {}, onFailure: 'warn' }).success).toBe(true);
  });

  it('leaves other guardrail types unaffected', () => {
    expect(GuardrailSpecSchema.safeParse({ type: 'blocklist', config: { terms: ['x'] } }).success).toBe(true);
  });
});

describe('validateRegexPattern', () => {
  it('returns null for a safe pattern and a reason otherwise', () => {
    expect(validateRegexPattern('abc')).toBeNull();
    expect(validateRegexPattern('')).not.toBeNull();
    expect(validateRegexPattern('(a)\\1')).not.toBeNull();
    expect(validateRegexPattern('a'.repeat(257))).toMatch(/exceeds/);
    expect(validateRegexPattern('a+b+c+d+')).toMatch(/unbounded/);
    expect(validateRegexPattern('[(]+x')).toBeNull();
  });

  it('refuses adjacent unbounded terms next to a wildcard, which backtrack polynomially', () => {
    for (const pattern of ['.*.*.*z', '.+.*', '.*?.*?z', '(.*)(.*)z', '[^x]*.*', '\\S+\\S+', '.*\\b.*', '[\\s\\S]*a*']) {
      expect(validateRegexPattern(pattern), pattern).toMatch(/adjacent unbounded/);
    }
  });

  it('accepts wildcards separated by a literal, lookarounds and group modifiers', () => {
    for (const pattern of ['a.*b.*c', '^.*$', '(?=.*a)(?=.*b)', '(?:abc)+', '(?<n>a)b', 'x{2,5}y', '\\b\\w+\\b']) {
      expect(validateRegexPattern(pattern), pattern).toBeNull();
    }
  });
});
