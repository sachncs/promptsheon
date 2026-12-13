import { createHash } from 'node:crypto';
import type { LoggerOptions } from 'pino';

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

/** Nesting below this depth is dropped rather than walked; telemetry never needs it. */
const MAX_REDACTION_DEPTH = 32;

/**
 * Recursively removes credentials and common PII before telemetry leaves a
 * process. Cycles and nesting deeper than {@link MAX_REDACTION_DEPTH} are
 * replaced with markers, so any value is safe to pass.
 */
export function redactTelemetry(value: unknown, sensitivity: RedactionSensitivity = 'internal'): unknown {
  if (sensitivity === 'public') return value;
  return redactValue(value, new WeakSet<object>(), 0);
}

function redactValue(value: unknown, ancestors: WeakSet<object>, depth: number): unknown {
  if (typeof value === 'string') return redactText(value);
  if (!value || typeof value !== 'object') return value;
  if (ancestors.has(value)) return '[Circular]';
  if (depth >= MAX_REDACTION_DEPTH) return '[Truncated]';
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redactValue(item, ancestors, depth + 1));
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value instanceof Error ? errorFields(value) : value)) {
      if (item === undefined) continue;
      const isCounter = typeof item === 'number' && TOKEN_COUNT_KEY.test(key);
      output[key] = SENSITIVE_KEY.test(key) && !isCounter ? '[REDACTED]' : redactValue(item, ancestors, depth + 1);
    }
    return output;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * An Error as the plain fields a log line carries, the shape of pino's error
 * serializer. Its message and stack are not enumerable, so walking the Error
 * itself would drop them, and a serializer running after redaction would then
 * have nothing left to show; as plain fields they are kept and redacted.
 */
function errorFields(error: Error): Record<string, unknown> {
  return {
    type: error.name,
    message: error.message,
    stack: error.stack,
    ...Object.fromEntries(Object.entries(error)),
    ...(error.cause === undefined ? {} : { cause: error.cause }),
  };
}

/**
 * Arguments of one log call with every message redacted. A string is
 * redacted in place. Pino takes the message of an Error logged on its own, or
 * of a fields object whose `err` is an Error and that has no message, from
 * `error.message`, which no formatter sees; such a call is given that message
 * redacted, and the Error goes under `err`, where the fields formatter
 * redacts it.
 */
function redactLogArguments(args: readonly unknown[]): unknown[] {
  const redacted = args.map((arg) => (typeof arg === 'string' ? redactText(arg) : arg));
  const [first] = redacted;
  if (first instanceof Error) redacted[0] = { err: first };
  const fields = redacted[0];
  if (redacted.length === 1 && isRecord(fields) && fields['err'] instanceof Error && fields['msg'] === undefined) {
    redacted.push(redactText(fields['err'].message));
  }
  return redacted;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

/**
 * Options of every logger the server's processes build. Each line's fields
 * and its message pass through {@link redactTelemetry}: credential-named keys
 * at any depth (request headers, provider error configs, request bodies, where
 * a caller's or provider's key ends up when a call fails), credential shapes
 * such as `sk-...` keys and bearer tokens in free text, and common PII. A
 * logged Error, on its own or in the fields, keeps its type, message and
 * stack, all redacted, and the line's message taken from it is redacted too.
 */
export function redactingLoggerOptions(level: string): LoggerOptions {
  return {
    level,
    // The fields formatter has already turned every Error into its redacted
    // fields; pino's error serializer, which runs after it, would take that
    // plain object for an Error and rename its type to `Object`.
    serializers: { err: (value: unknown) => value },
    formatters: {
      log: (fields) => redactTelemetry(fields) as Record<string, unknown>,
    },
    hooks: {
      logMethod(args, method) {
        method.apply(this, redactLogArguments(args) as Parameters<typeof method>);
      },
    },
  };
}
