/** Longest manifest-supplied regex accepted, in characters. */
export const MAX_REGEX_PATTERN_LENGTH = 256;
/** Cap on unbounded quantifiers: bounds the polynomial blow-up of adjacent overlapping ones. */
const MAX_UNBOUNDED_QUANTIFIERS = 3;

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
