import { describe, expect, it } from 'vitest';
import { truncateUtf16 } from './text.js';

describe('truncateUtf16', () => {
  it('returns short text unchanged and cuts long text at the limit', () => {
    expect(truncateUtf16('abc', 5)).toBe('abc');
    expect(truncateUtf16('abcdef', 3)).toBe('abc');
    expect(truncateUtf16('abc', 0)).toBe('');
  });

  it('never leaves a lone surrogate when the limit falls inside a pair', () => {
    const text = 'ab😀cd';
    expect(truncateUtf16(text, 3)).toBe('ab');
    expect(truncateUtf16(text, 4)).toBe('ab😀');
    expect(truncateUtf16('😀😀', 1)).toBe('');
    expect(encodeURIComponent(truncateUtf16(text, 3))).toBe('ab');
  });

  it('rejects a negative or fractional limit', () => {
    expect(() => truncateUtf16('abc', -1)).toThrow(RangeError);
    expect(() => truncateUtf16('abc', 1.5)).toThrow(RangeError);
  });
});
