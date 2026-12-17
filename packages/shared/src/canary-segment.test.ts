import { describe, expect, it } from 'vitest';
import {
  CANARY_SEGMENT_MAX_DEPTH,
  CANARY_SEGMENT_MAX_LENGTH,
  CANARY_SEGMENT_MAX_LIST,
  describeCanarySegmentError,
  matchesCanarySegment,
  parseCanarySegment,
  type CanaryRequestContext,
  type CanarySegment,
} from './canary-segment.js';
import { CanaryRuleSchema } from './validation.js';

function parsed(source: string): CanarySegment {
  const result = parseCanarySegment(source);
  if (!result.ok) throw new Error(`expected ${source} to parse: ${result.message}`);
  return result.segment;
}

function failure(source: string): { message: string; position: number } {
  const result = parseCanarySegment(source);
  if (result.ok) throw new Error(`expected ${source} not to parse`);
  return result;
}

const BETA_USER: CanaryRequestContext = {
  organizationId: 'org-1',
  userId: 'u-7',
  environment: 'prod',
  headers: { 'x-segment-cohort': 'beta' },
};

describe('parseCanarySegment', () => {
  it('parses comparisons, lists and header attributes', () => {
    expect(parsed('user == "u-7"')).toEqual({ kind: 'compare', attribute: 'user', operator: '==', value: 'u-7' });
    expect(parsed('environment != "prod"')).toEqual({ kind: 'compare', attribute: 'environment', operator: '!=', value: 'prod' });
    expect(parsed('organization in ["a", "b"]')).toEqual({ kind: 'in', attribute: 'organization', values: ['a', 'b'] });
    expect(parsed('header.x-segment-cohort == "beta"')).toEqual({ kind: 'compare', attribute: 'header.x-segment-cohort', operator: '==', value: 'beta' });
  });

  it('binds not tighter than and, and and tighter than or', () => {
    expect(parsed('not user == "a" and user == "b" or user == "c"')).toEqual({
      kind: 'or',
      operands: [
        {
          kind: 'and',
          operands: [
            { kind: 'not', operand: { kind: 'compare', attribute: 'user', operator: '==', value: 'a' } },
            { kind: 'compare', attribute: 'user', operator: '==', value: 'b' },
          ],
        },
        { kind: 'compare', attribute: 'user', operator: '==', value: 'c' },
      ],
    });
    expect(parsed('user == "a" and (user == "b" or user == "c")')).toMatchObject({ kind: 'and', operands: [{ kind: 'compare' }, { kind: 'or' }] });
  });

  it('reads escaped quotes and backslashes, and keeps other characters as they are', () => {
    expect(parsed(String.raw`user == "a\"b\\c"`)).toMatchObject({ value: 'a"b\\c' });
    expect(parsed('user == "and or not ( ) [ ]"')).toMatchObject({ value: 'and or not ( ) [ ]' });
    expect(parsed('user == ""')).toMatchObject({ value: '' });
  });

  it.each([
    ['', 'the expression is empty; leave it out to target all traffic', 0],
    ['   ', 'the expression is empty; leave it out to target all traffic', 0],
    ['tenant == "a"', "unknown attribute 'tenant'; use organization, user, environment or header.x-segment-...", 0],
    ['header.authorization == "x"', 'only lowercase request headers named x-segment-... (at most 64 characters) may be matched, e.g. header.x-segment-cohort', 0],
    ['header.x-api-key == "x"', 'only lowercase request headers named x-segment-... (at most 64 characters) may be matched, e.g. header.x-segment-cohort', 0],
    ['header.X-Segment-Cohort == "x"', 'only lowercase request headers named x-segment-... (at most 64 characters) may be matched, e.g. header.x-segment-cohort', 0],
    ['user = "a"', "expected '==' but found '='", 5],
    ['user == a', "expected a double-quoted string but found 'a'", 8],
    ['user == "a', 'unterminated string', 8],
    [String.raw`user == "a\n"`, String.raw`only \" and \\ may be escaped in a string`, 10],
    ['user "a"', `expected '==', '!=' or 'in' but found the string "a"`, 5],
    ['user == "a" user == "b"', "expected 'and', 'or' or the end of the expression but found 'user'", 12],
    ['user == "a" and', 'expected an attribute (organization, user, environment or header.x-segment-...) but found the end of the expression', 15],
    ['(user == "a"', "expected ')' but found the end of the expression", 12],
    ['user in []', `expected a double-quoted string but found ']'`, 9],
    ['user in ["a",]', `expected a double-quoted string but found ']'`, 13],
    ['user == "a" ; drop', "unexpected character ';'", 12],
    ['and == "a"', "expected an attribute (organization, user, environment or header.x-segment-...) but found 'and'", 0],
  ])('refuses %j: %s', (source, message, position) => {
    expect(failure(source)).toEqual({ ok: false, message, position });
  });

  it('bounds the source, the nesting, the list and each string', () => {
    expect(failure(`user == "${'a'.repeat(CANARY_SEGMENT_MAX_LENGTH)}"`).message).toMatch(/at most 1000 characters/);
    const deep = `${'not '.repeat(CANARY_SEGMENT_MAX_DEPTH)}user == "a"`;
    expect(parseCanarySegment(deep).ok).toBe(true);
    expect(failure(`not ${deep}`).message).toBe(`nesting is limited to ${CANARY_SEGMENT_MAX_DEPTH} levels`);
    expect(failure(`${'('.repeat(CANARY_SEGMENT_MAX_DEPTH + 1)}user == "a"${')'.repeat(CANARY_SEGMENT_MAX_DEPTH + 1)}`).message).toMatch(/nesting/);
    const list = (count: number) => `user in [${Array.from({ length: count }, (_, i) => `"${i}"`).join(',')}]`;
    expect(parseCanarySegment(list(CANARY_SEGMENT_MAX_LIST)).ok).toBe(true);
    expect(failure(list(CANARY_SEGMENT_MAX_LIST + 1)).message).toBe(`a list may hold at most ${CANARY_SEGMENT_MAX_LIST} values`);
    expect(failure(`user == "${'a'.repeat(257)}"`).message).toBe('a string may hold at most 256 characters');
  });

  it('describes a failure with a 1-based character position', () => {
    expect(describeCanarySegmentError(failure('user = "a"'))).toBe("expected '==' but found '=' (at character 6)");
  });
});

describe('matchesCanarySegment', () => {
  const matches = (source: string, context: CanaryRequestContext = BETA_USER) => matchesCanarySegment(parsed(source), context);

  it('compares each attribute exactly and case-sensitively', () => {
    expect(matches('organization == "org-1"')).toBe(true);
    expect(matches('user == "u-7"')).toBe(true);
    expect(matches('user == "U-7"')).toBe(false);
    expect(matches('environment in ["staging", "prod"]')).toBe(true);
    expect(matches('header.x-segment-cohort == "beta"')).toBe(true);
    expect(matches('header.x-segment-cohort != "beta"')).toBe(false);
  });

  it('treats an attribute the request lacks as equal to nothing', () => {
    const anonymous: CanaryRequestContext = { organizationId: 'org-1' };
    expect(matches('user == "u-7"', anonymous)).toBe(false);
    expect(matches('user != "u-7"', anonymous)).toBe(true);
    expect(matches('user in ["u-7"]', anonymous)).toBe(false);
    expect(matches('header.x-segment-cohort == ""', anonymous)).toBe(false);
  });

  it('combines with and, or and not', () => {
    expect(matches('user == "u-7" and environment == "dev"')).toBe(false);
    expect(matches('user == "u-7" or environment == "dev"')).toBe(true);
    expect(matches('not (user == "u-7" or environment == "dev")')).toBe(false);
  });
});

describe('CanaryRuleSchema', () => {
  it('accepts a rule with or without a window and segment, and null to clear them', () => {
    expect(CanaryRuleSchema.safeParse({ percent: 10 }).success).toBe(true);
    expect(CanaryRuleSchema.safeParse({ percent: 10, windowSeconds: null, segmentExpr: null }).success).toBe(true);
    expect(CanaryRuleSchema.safeParse({ percent: 10, windowSeconds: 3600, segmentExpr: 'user == "a"' }).success).toBe(true);
  });

  it('names what is wrong with a segment expression and where', () => {
    const result = CanaryRuleSchema.safeParse({ percent: 10, segmentExpr: 'tenant == "a"' });
    expect(result.success).toBe(false);
    expect(result.error?.issues).toEqual([expect.objectContaining({
      path: ['segmentExpr'],
      message: "invalid segment expression: unknown attribute 'tenant'; use organization, user, environment or header.x-segment-... (at character 1)",
    })]);
  });

  it('refuses a window of zero or over thirty days', () => {
    expect(CanaryRuleSchema.safeParse({ percent: 10, windowSeconds: 0 }).success).toBe(false);
    expect(CanaryRuleSchema.safeParse({ percent: 10, windowSeconds: 2_592_001 }).success).toBe(false);
    expect(CanaryRuleSchema.safeParse({ percent: 10, windowSeconds: 2_592_000 }).success).toBe(true);
  });

  it('takes a live sample rate from 0 (off) to 1 (every run), or none for the default', () => {
    for (const liveSampleRate of [0, 0.05, 1, null, undefined]) {
      expect(CanaryRuleSchema.safeParse({ percent: 10, liveSampleRate }).success, String(liveSampleRate)).toBe(true);
    }
    for (const liveSampleRate of [-0.01, 1.01, '0.5']) {
      expect(CanaryRuleSchema.safeParse({ percent: 10, liveSampleRate }).success, String(liveSampleRate)).toBe(false);
    }
  });
});
