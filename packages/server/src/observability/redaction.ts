import { createHash } from 'node:crypto';

const SENSITIVE_KEY = /(?:api[-_]?key|authorization|cookie|password|secret|token|credential|private[-_]?key|access[-_]?key)/i;
/** Usage counters such as totalTokens or max_tokens are metrics, not credentials. */
const TOKEN_COUNT_KEY = /^(?:tokens|(?:total|max|min|prompt|completion|input|output|reasoning|thinking|cache\w*?)[-_]?tokens?(?:[-_]?(?:count|used|limit|budget))?)$/i;
const SECRET_KEY_NAME = String.raw`[\w-]{0,40}(?:api[-_]?key|authorization|password|passwd|secret|token|credential|private[-_]?key|access[-_]?key)[\w-]{0,40}`;
/** `key: value` pairs in prose, env files and JSON (including JSON escaped inside a string). */
const KEY_VALUE_SECRET = new RegExp(
  String.raw`(\\?["']?)(${SECRET_KEY_NAME})\1\s*[:=]\s*(?:\\?"[^"\\]*\\?"|'[^']*'|[^\s,;"'}\]]+)`,
  'gi',
);
const BEARER_TOKEN = /\bBearer\s+[\w.~+/=-]{8,}/gi;
/** Provider credential shapes that appear without any key name next to them. */
const CREDENTIAL_SHAPES: readonly RegExp[] = [
  /\bsk-[\w-]{16,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\beyJ[\w-]{5,}\.eyJ[\w-]{5,}\.[\w-]{5,}/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{30,})/g,
  /\bxox[abprs]-[\w-]{10,}/g,
];
const CARD_CANDIDATE = /\b\d(?:[ -]?\d){12,18}\b/g;

function isLuhnValid(digits: string): boolean {
  let sum = 0;
  for (let index = 0; index < digits.length; index += 1) {
    let digit = Number(digits[digits.length - 1 - index]);
    if (index % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

function redactText(text: string): string {
  let result = text.replace(BEARER_TOKEN, 'Bearer [REDACTED]');
  for (const shape of CREDENTIAL_SHAPES) result = result.replace(shape, '[REDACTED]');
  result = result.replace(KEY_VALUE_SECRET, (match: string, quote: string, key: string) => {
    const value = match.slice(match.search(/[:=]/) + 1).trim();
    return TOKEN_COUNT_KEY.test(key) && /^\d+$/.test(value) ? match : `${quote}${key}${quote}=[REDACTED]`;
  });
  result = result
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[REDACTED_EMAIL]')
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[REDACTED_SSN]');
  return result.replace(CARD_CANDIDATE, (match) => (isLuhnValid(match.replace(/\D/g, '')) ? '[REDACTED_CARD]' : match));
}

/** How sensitive a payload is: `public`, `internal` or `sensitive`. Higher sensitivity redacts more. */
export type RedactionSensitivity = 'public' | 'internal' | 'sensitive';

/** Recursively removes credentials and common PII before telemetry leaves a process. */
export function redactTelemetry(value: unknown, sensitivity: RedactionSensitivity = 'internal'): unknown {
  if (sensitivity === 'public') return value;
  if (typeof value === 'string') {
    return redactText(value);
  }
  if (Array.isArray(value)) return value.map((item) => redactTelemetry(item, sensitivity));
  if (value && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      const isCounter = typeof item === 'number' && TOKEN_COUNT_KEY.test(key);
      output[key] = SENSITIVE_KEY.test(key) && !isCounter ? '[REDACTED]' : redactTelemetry(item, sensitivity);
    }
    return output;
  }
  return value;
}

/** Stable JSON encoding used for evidence hashes and export verification. */
export function canonicalTelemetryJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalTelemetryJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalTelemetryJson(record[key])}`).join(',')}}`;
}

/** Hashes the redacted canonical payload stored with an evidence record. */
export function hashTelemetry(value: unknown): string {
  return createHash('sha256').update(canonicalTelemetryJson(value), 'utf8').digest('hex');
}
