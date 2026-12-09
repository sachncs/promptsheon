import type { AppConfig, GuardrailSpec, Manifest } from '@promptsheon/shared';
import { z } from 'zod';
import { SseHub } from '../../sse/hub.js';

/** Inputs a guardrail inspects: the node's values plus identifying context. */
export interface GuardrailContext {
  manifest: Manifest;
  nodeId: string;
  executionId: string;
  values: unknown[];
  phase: 'pre' | 'post';
}

/** Longest manifest-supplied regex accepted, in characters. */
export const MAX_REGEX_PATTERN_LENGTH = 256;
/** Largest single value a manifest regex is run against; larger values fail closed. */
export const MAX_REGEX_INPUT_LENGTH = 100_000;
/** Cap on unbounded quantifiers: bounds the polynomial blow-up of adjacent overlapping ones. */
const MAX_UNBOUNDED_QUANTIFIERS = 3;

const RegexConfigSchema = z.object({ pattern: z.string().min(1) });
const BlocklistConfigSchema = z.object({ terms: z.array(z.string()) });
const JSON_TYPES = ['string', 'number', 'boolean', 'object', 'array', 'null'] as const;
type JsonType = (typeof JSON_TYPES)[number];
const SchemaConfigSchema = z.object({
  allowedKeys: z.array(z.string()).optional(),
  required: z.array(z.string()).optional(),
  types: z.record(z.string(), z.enum(JSON_TYPES)).optional(),
});

/** Outcome of one guardrail: pass, a content failure, or a broken configuration. */
type GuardrailOutcome =
  | { kind: 'pass' }
  | { kind: 'fail'; reason: string }
  | { kind: 'misconfigured'; reason: string };

const PASS: GuardrailOutcome = { kind: 'pass' };

function fail(reason: string): GuardrailOutcome {
  return { kind: 'fail', reason };
}

function misconfigured(detail: string): GuardrailOutcome {
  return { kind: 'misconfigured', reason: `invalid guardrail configuration: ${detail}` };
}

/**
 * Reject regexes that can backtrack catastrophically. JavaScript has no safe
 * matcher in the standard library, so patterns are screened structurally: a
 * quantified group may not itself contain an unbounded quantifier or an
 * alternation, back-references are refused and unbounded quantifiers are
 * capped. Returns the rejection reason, or null when the pattern is acceptable.
 */
export function validateRegexPattern(pattern: string): string | null {
  if (pattern.length === 0) return 'pattern is empty';
  if (pattern.length > MAX_REGEX_PATTERN_LENGTH) return `pattern exceeds ${MAX_REGEX_PATTERN_LENGTH} characters`;
  try {
    new RegExp(pattern);
  } catch {
    return 'pattern is not a valid regular expression';
  }

  const groups: Array<{ risky: boolean }> = [];
  let unbounded = 0;
  const markQuantified = (): void => {
    unbounded += 1;
    const top = groups[groups.length - 1];
    if (top) top.risky = true;
  };
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === '\\') {
      const next = pattern[i + 1] ?? '';
      if (/[1-9k]/.test(next)) return 'back-references are not allowed';
      i += 1;
    } else if (char === '[') {
      i += 1;
      while (i < pattern.length && pattern[i] !== ']') i += pattern[i] === '\\' ? 2 : 1;
    } else if (char === '(') {
      groups.push({ risky: false });
    } else if (char === '|') {
      const top = groups[groups.length - 1];
      if (top) top.risky = true;
    } else if (char === ')') {
      const group = groups.pop();
      const next = pattern[i + 1];
      const repeated = next === '*' || next === '+' || (next === '{' && repeatCount(pattern.slice(i + 1)) > 1);
      if (group?.risky && repeated) return 'nested quantifiers or quantified alternation can backtrack catastrophically';
      if (group?.risky) {
        const parent = groups[groups.length - 1];
        if (parent) parent.risky = true;
      }
    } else if (char === '*' || char === '+') {
      markQuantified();
    } else if (char === '{') {
      if (repeatCount(pattern.slice(i)) > 99) markQuantified();
    }
  }
  return unbounded > MAX_UNBOUNDED_QUANTIFIERS ? `more than ${MAX_UNBOUNDED_QUANTIFIERS} unbounded quantifiers` : null;
}

/** Maximum repetitions a leading `{n}`, `{n,}` or `{n,m}` allows; 0 when the text is not a quantifier. */
function repeatCount(text: string): number {
  const range = /^\{(\d+)(,(\d*))?\}/.exec(text);
  if (!range) return 0;
  if (range[2] === undefined) return Number(range[1]);
  return range[3] === '' ? Infinity : Number(range[3]);
}

function describeJsonType(value: unknown): JsonType {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  const kind = typeof value;
  return kind === 'string' || kind === 'number' || kind === 'boolean' ? kind : 'object';
}

/** Objects pass through; JSON text is parsed because the executor hands guardrails serialized values. */
function asRecord(value: unknown): Record<string, unknown> | null {
  let candidate = value;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate) as unknown;
    } catch {
      return null;
    }
  }
  return describeJsonType(candidate) === 'object' ? (candidate as Record<string, unknown>) : null;
}

function evaluateRegex(config: Record<string, unknown>, values: unknown[]): GuardrailOutcome {
  const parsed = RegexConfigSchema.safeParse(config);
  if (!parsed.success) return misconfigured('regex requires a non-empty string pattern');
  const rejection = validateRegexPattern(parsed.data.pattern);
  if (rejection) return misconfigured(rejection);
  const regex = new RegExp(parsed.data.pattern);
  for (const value of values) {
    if (typeof value !== 'string') continue;
    if (value.length > MAX_REGEX_INPUT_LENGTH) return fail(`regex guardrail value too large to scan (${value.length} characters)`);
    if (regex.test(value)) return fail(`regex match: ${parsed.data.pattern}`);
  }
  return PASS;
}

function evaluateBlocklist(config: Record<string, unknown>, values: unknown[]): GuardrailOutcome {
  const parsed = BlocklistConfigSchema.safeParse(config);
  if (!parsed.success) return misconfigured('blocklist requires terms: string[]');
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const haystack = value.toLowerCase();
    const hit = parsed.data.terms.find((term) => haystack.includes(term.toLowerCase()));
    if (hit !== undefined) return fail(`blocklist match: ${hit}`);
  }
  return PASS;
}

function evaluateSchema(config: Record<string, unknown>, values: unknown[]): GuardrailOutcome {
  const parsed = SchemaConfigSchema.safeParse(config);
  if (!parsed.success) return misconfigured('schema accepts allowedKeys, required (string[]) and types (key to JSON type)');
  const { allowedKeys = [], required = [], types = {} } = parsed.data;
  const structured = required.length > 0 || Object.keys(types).length > 0;
  for (const value of values) {
    const record = asRecord(value);
    if (!record) {
      if (structured) return fail('schema violation: expected an object');
      continue;
    }
    const extraKeys = Object.keys(record).filter((key) => !allowedKeys.includes(key) && !(key in types) && !required.includes(key));
    if (extraKeys.length > 0 && (allowedKeys.length > 0 || !structured)) {
      return fail(`schema violation: extra keys ${extraKeys.join(', ')}`);
    }
    const missing = required.filter((key) => !Object.hasOwn(record, key));
    if (missing.length > 0) return fail(`schema violation: missing required keys ${missing.join(', ')}`);
    for (const [key, expected] of Object.entries(types)) {
      if (Object.hasOwn(record, key) && describeJsonType(record[key]) !== expected) {
        return fail(`schema violation: ${key} must be ${expected}`);
      }
    }
  }
  return PASS;
}

function evaluateGuardrail(spec: GuardrailSpec, values: unknown[]): GuardrailOutcome {
  if (!spec.enabled) return PASS;
  switch (spec.type) {
    case 'regex':
      return evaluateRegex(spec.config, values);
    case 'blocklist':
      return evaluateBlocklist(spec.config, values);
    case 'schema':
      return evaluateSchema(spec.config, values);
    case 'pii-redaction':
      for (let i = 0; i < values.length; i++) {
        const value = values[i];
        if (typeof value === 'string') values[i] = redactPii(value);
      }
      return PASS;
    case 'llm-judge':
      // Failing closed is deliberate: a manifest that asks for a judge must not run unguarded.
      return misconfigured('llm-judge guardrails are not implemented; remove the guardrail or disable it');
    default:
      return misconfigured(`unknown guardrail type ${String((spec as { type: unknown }).type)}`);
  }
}

/**
 * Run a single pre- or post- guardrail against the given values.
 * Returns a description of the failure, or null if the guardrail passed.
 * A broken configuration is reported as a failure too (fail closed).
 *
 * Supported types:
 * - regex: tests each string value against a screened, length-bounded pattern
 * - blocklist: tests each string value against any of the blocklist terms
 * - schema: checks keys, required keys and JSON types of object (or JSON text) values
 * - pii-redaction: applies redaction; always passes but mutates values
 * - llm-judge: not implemented; always fails closed when enabled
 */
export function runGuardrail(spec: GuardrailSpec, context: GuardrailContext): string | null {
  const outcome = evaluateGuardrail(spec, context.values);
  return outcome.kind === 'pass' ? null : outcome.reason;
}

function redactPii(input: string): string {
  return input
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[SSN]')
    .replace(/\b\d{4}[- ]?\d{4}[- ]?\d{4}[- ]?\d{4}\b/g, '[CARD]')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[EMAIL]');
}

/** Sink used to surface guardrail blocks and warnings to SSE subscribers. */
export interface GuardrailBroadcast {
  hub: SseHub;
  config: AppConfig;
}

/** Runs every guardrail in order; the first blocking or misconfigured one stops the node. */
export function runAllGuardrails(
  specs: GuardrailSpec[],
  context: GuardrailContext,
  broadcast: GuardrailBroadcast,
): { allowed: boolean; redactedValues: unknown[] } {
  const values = [...context.values];

  for (const spec of specs) {
    const outcome = evaluateGuardrail(spec, values);
    if (outcome.kind === 'pass') continue;
    // A broken guardrail must never degrade into a warning.
    if (spec.onFailure === 'block' || outcome.kind === 'misconfigured') {
      broadcast.hub.broadcast({
        type: 'error',
        data: { kind: 'guardrail_block', manifestHash: context.manifest.id, nodeId: context.nodeId, spec: spec.type, reason: outcome.reason },
        timestamp: new Date().toISOString(),
      });
      return { allowed: false, redactedValues: values };
    }
    broadcast.hub.broadcast({
      type: 'alert',
      data: { kind: 'guardrail_warn', manifestHash: context.manifest.id, nodeId: context.nodeId, spec: spec.type, reason: outcome.reason },
      timestamp: new Date().toISOString(),
    });
  }
  return { allowed: true, redactedValues: values };
}