import { describe, expect, it } from 'vitest';
import { redactTelemetry } from '../src/observability/redaction.js';

const SECRETS: ReadonlyArray<readonly [string, string]> = [
  ['anthropic key', 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd'],
  ['openai key', 'sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'],
  ['aws access key', 'AKIAIOSFODNN7EXAMPLE'],
  ['aws temp key', 'ASIAIOSFODNN7EXAMPLE'],
  ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk'],
  ['github pat', 'ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'],
  ['bearer token', 'Bearer abcdef0123456789abcdef'],
];

describe('redactTelemetry free-text secrets', () => {
  it.each(SECRETS)('redacts a bare %s embedded in prose', (_name, secret) => {
    const out = redactTelemetry(`the value was ${secret} in the log line`) as string;
    expect(out).not.toContain(secret.replace(/^Bearer /, ''));
  });

  it.each([
    ['plain JSON', '{"password":"hunter2xyz"}', 'hunter2xyz'],
    ['spaced JSON', '{ "apiKey" : "zzz-secret-value" }', 'zzz-secret-value'],
    ['escaped JSON inside a string', '{\\"password\\":\\"hunter2xyz\\"}', 'hunter2xyz'],
    ['single quoted', "password: 'hunter2xyz'", 'hunter2xyz'],
    ['quoted value with spaces', '{"secret":"two words here"}', 'two words'],
    ['header style', 'Authorization: Bearer abcdef0123456789abcdef', 'abcdef0123456789abcdef'],
    ['prefixed key', 'access_token=abc123def456', 'abc123def456'],
    ['env style', 'ANTHROPIC_API_KEY=abc123def456', 'abc123def456'],
  ])('redacts %s', (_name, text, leaked) => {
    expect(redactTelemetry(text) as string).not.toContain(leaked);
  });

  it('keeps the legacy key=value redaction format', () => {
    expect(redactTelemetry('token=abc email=a@b.io')).toBe('token=[REDACTED] email=[REDACTED_EMAIL]');
  });
});

describe('redactTelemetry does not over-redact', () => {
  it('keeps numeric token-count fields', () => {
    const value = { totalTokens: 120, maxTokens: 4096, promptTokens: 80, completion_tokens: 40, max_tokens: 10, usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3 } };
    expect(redactTelemetry(value)).toEqual(value);
  });

  it('still redacts a string value stored under a token-ish key', () => {
    expect(redactTelemetry({ accessToken: 'abc', apiToken: 5 })).toEqual({ accessToken: '[REDACTED]', apiToken: '[REDACTED]' });
  });

  it('does not touch token counts in prose', () => {
    expect(redactTelemetry('max_tokens=4096 totalTokens: 120')).toBe('max_tokens=4096 totalTokens: 120');
  });

  it('does not treat timestamps or long ids as card numbers', () => {
    const text = 'ts 1700000000000 id 12345678901234567890 at 2026-01-01 12:00:00';
    expect(redactTelemetry(text)).toBe(text);
  });

  it('redacts a Luhn-valid card number', () => {
    expect(redactTelemetry('card 4111 1111 1111 1111 end')).toBe('card [REDACTED_CARD] end');
    expect(redactTelemetry('card 4111-1111-1111-1111')).toBe('card [REDACTED_CARD]');
  });

  it('leaves public sensitivity untouched', () => {
    expect(redactTelemetry('password=x', 'public')).toBe('password=x');
  });
});

describe('redactTelemetry fuzz', () => {
  function rng(seed: number): () => number {
    let state = seed;
    return () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 2 ** 32;
    };
  }
  const ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  function randomToken(next: () => number, length: number): string {
    return Array.from({ length }, () => ALPHABET[Math.floor(next() * ALPHABET.length)]).join('');
  }

  it('never leaks a generated secret in any wrapper shape', () => {
    const next = rng(42);
    const wrappers: Array<(secret: string) => string> = [
      (s) => `password=${s}`,
      (s) => `{"password":"${s}"}`,
      (s) => JSON.stringify({ nested: JSON.stringify({ api_key: s }) }),
      (s) => `Authorization: Bearer ${s}`,
      (s) => `see sk-ant-${s} here`,
      (s) => `key AKIA${s.toUpperCase().replace(/[^A-Z0-9]/g, 'A').padEnd(16, 'A').slice(0, 16)} here`,
    ];
    for (let i = 0; i < 300; i += 1) {
      const secret = randomToken(next, 20 + Math.floor(next() * 20));
      const wrap = wrappers[i % wrappers.length];
      if (!wrap) throw new Error('unreachable');
      const text = wrap(secret);
      const body = text.includes('AKIA') ? text.match(/AKIA[A-Z0-9]{16}/)?.[0] ?? secret : secret;
      expect(redactTelemetry(text) as string, text).not.toContain(body);
    }
  });

  it('is idempotent and total on arbitrary strings', () => {
    const next = rng(7);
    for (let i = 0; i < 200; i += 1) {
      const text = Array.from({ length: 80 }, () => String.fromCharCode(32 + Math.floor(next() * 95))).join('');
      const once = redactTelemetry(text);
      expect(redactTelemetry(once)).toEqual(once);
    }
  });

  it('stays linear on adversarial long inputs', () => {
    const inputs = ['a'.repeat(200_000), '1 '.repeat(100_000), '-'.repeat(200_000), 'password'.repeat(20_000), 'sk-'.repeat(60_000)];
    const started = performance.now();
    for (const input of inputs) redactTelemetry(input);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
