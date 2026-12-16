import { describe, expect, it } from 'vitest';
import { comparableText, decodeExpected } from '../src/evaluation/expected.js';

describe('decodeExpected', () => {
  it('reads JSON as JSON and any other text as the expected answer itself', () => {
    expect(decodeExpected('"Paris"')).toBe('Paris');
    expect(decodeExpected('Paris')).toBe('Paris');
    expect(decodeExpected('{"city":"Paris"}')).toEqual({ city: 'Paris' });
    expect(decodeExpected('4')).toBe(4);
  });
});

describe('comparableText', () => {
  it('decodes a JSON string, writes other JSON compactly and trims plain text', () => {
    expect(comparableText(' "Paris" ')).toBe('Paris');
    expect(comparableText(' Paris\n')).toBe('Paris');
    expect(comparableText('{ "a": [1, 2] }')).toBe('{"a":[1,2]}');
  });
});
