import { describe, expect, it } from 'vitest';
import { canonicalJson, canonicalSha256 } from './canonical-json.js';

describe('canonicalJson', () => {
  it('sorts keys at every depth and leaves array order alone', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, 1], c: null } })).toBe('{"a":{"c":null,"d":[3,1]},"b":1}');
  });

  it('gives the same form to NFC/NFD text and CRLF/LF line endings', () => {
    expect(canonicalJson({ name: 'café', text: 'a\r\nb\rc' })).toBe(canonicalJson({ name: 'café', text: 'a\nb\nc' }));
  });

  it('refuses runaway nesting', () => {
    let deep: unknown = 'leaf';
    for (let level = 0; level < 70; level += 1) deep = { next: deep };
    expect(() => canonicalJson(deep)).toThrow(/nesting depth/);
  });

  it('hashes the canonical form', () => {
    expect(canonicalSha256({ b: 1, a: 2 })).toBe(canonicalSha256({ a: 2, b: 1 }));
    expect(canonicalSha256({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
    expect(canonicalSha256({ a: 1 })).not.toBe(canonicalSha256({ a: 2 }));
  });
});
