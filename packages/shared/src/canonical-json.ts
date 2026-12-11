import { createHash } from 'node:crypto';

/** Nesting deeper than this is refused rather than walked. */
const MAX_CANONICAL_DEPTH = 64;

/**
 * Canonical JSON of a value, the input to every content address: object keys
 * sorted, strings NFC-normalised with `\n` line endings, no whitespace. Two
 * values that differ only in key order, Unicode composition or line endings
 * have the same canonical form.
 *
 * @throws Error when the value nests deeper than {@link MAX_CANONICAL_DEPTH}.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortCanonicalValue(value, 0));
}

/** Lower-case hex SHA-256 of a value's {@link canonicalJson}. */
export function canonicalSha256(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

function sortCanonicalValue(value: unknown, depth: number): unknown {
  if (depth > MAX_CANONICAL_DEPTH) throw new Error(`value exceeds the maximum canonical nesting depth of ${MAX_CANONICAL_DEPTH}`);
  if (typeof value === 'string') return value.normalize('NFC').replace(/\r\n?/g, '\n');
  if (Array.isArray(value)) return value.map((item) => sortCanonicalValue(item, depth + 1));
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, sortCanonicalValue(record[key], depth + 1)]),
    );
  }
  return value;
}
