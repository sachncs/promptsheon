/**
 * The value a stored dataset case expects. A case's expected value is JSON
 * when it parses as JSON (`"Paris"`, `{"city":"Paris"}`, `4`); any other text
 * (`Paris`) is the expected answer itself, as if it had been written as a
 * JSON string. Every scorer reads expected values through this one rule.
 */
export function decodeExpected(raw: string): unknown {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed;
  } catch {
    return raw;
  }
}

/**
 * The form in which an answer and an expected value are compared as text:
 * trimmed, with a JSON string decoded to its text (so `"Paris"` and `Paris`
 * compare equal) and any other JSON value written compactly (so whitespace
 * inside an object or array does not matter).
 */
export function comparableText(value: string): string {
  const trimmed = value.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
  return typeof parsed === 'string' ? parsed.trim() : JSON.stringify(parsed);
}
