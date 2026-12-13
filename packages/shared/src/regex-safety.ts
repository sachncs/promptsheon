/** Longest manifest-supplied regex accepted, in characters. */
export const MAX_REGEX_PATTERN_LENGTH = 256;
/** Cap on unbounded quantifiers: bounds the polynomial blow-up of overlapping ones. */
const MAX_UNBOUNDED_QUANTIFIERS = 3;

/**
 * One element of a pattern sequence for the adjacency check: an atom with its
 * quantifier, or a whole group (which carries what any of its contents had).
 */
interface Term {
  /** Repeated without an upper bound (`*`, `+`, `{n,}`, or very large `{n,m}`). */
  unbounded: boolean;
  /** Matches almost any character (`.`, `\S`, `[^...]`, ...), so it overlaps whatever is next to it. */
  wild: boolean;
}

/** Per open group: whether its contents can backtrack badly, and the sequence it interrupted. */
interface GroupFrame {
  risky: boolean;
  /** A lookahead or lookbehind: it consumes nothing, so it is not a term of the enclosing sequence. */
  lookaround: boolean;
  contents: Term;
  last: Term | null;
  beforeLast: Term | null;
}

const WILD_ESCAPES = new Set(['S', 'W', 'D']);
const ZERO_WIDTH = new Set(['^', '$']);
const QUANTIFIER_BRACE = /^\{\d+(,\d*)?\}/;

/**
 * Reject regexes that are obviously able to backtrack catastrophically.
 *
 * This is a first-line screen, not a guarantee: JavaScript has no linear-time
 * matcher in the standard library and no structural screen catches every
 * super-linear pattern, so every server-side match of a caller-supplied
 * pattern must also run under a time limit. The screen refuses a quantified
 * group that itself contains an unbounded quantifier or an alternation,
 * back-references, two adjacent unbounded terms where either is a wildcard
 * (such as `.*.*`, whose split points multiply), and more than
 * {@link MAX_UNBOUNDED_QUANTIFIERS} unbounded quantifiers overall. A group
 * counts as unbounded or wild when anything inside it is, which is
 * conservative: `(a.*)(b.*)` is refused where `a.*b.*` is accepted.
 * Returns the rejection reason, or null when the pattern is acceptable.
 */
export function validateRegexPattern(pattern: string): string | null {
  if (pattern.length === 0) return 'pattern is empty';
  if (pattern.length > MAX_REGEX_PATTERN_LENGTH) return `pattern exceeds ${MAX_REGEX_PATTERN_LENGTH} characters`;
  try {
    new RegExp(pattern);
  } catch {
    return 'pattern is not a valid regular expression';
  }

  const groups: GroupFrame[] = [];
  let unbounded = 0;
  let last: Term | null = null;
  let beforeLast: Term | null = null;
  const pushTerm = (term: Term): void => {
    beforeLast = last;
    last = term;
    const top = groups[groups.length - 1];
    if (top) {
      top.contents.unbounded ||= term.unbounded;
      top.contents.wild ||= term.wild && term.unbounded;
    }
  };
  const adjacentWildcards = (): boolean => {
    const current: Term | null = last;
    const previous: Term | null = beforeLast;
    return current !== null && previous !== null && current.unbounded && previous.unbounded && (current.wild || previous.wild);
  };
  const markUnbounded = (): string | null => {
    unbounded += 1;
    const top = groups[groups.length - 1];
    if (top) top.risky = true;
    if (last) {
      last.unbounded = true;
      if (top) {
        top.contents.unbounded = true;
        top.contents.wild ||= last.wild;
      }
    }
    return adjacentWildcards() ? ADJACENT_WILDCARD_REASON : null;
  };

  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i] ?? '';
    if (char === '\\') {
      const next = pattern[i + 1] ?? '';
      if (/[1-9k]/.test(next)) return 'back-references are not allowed';
      // \b and \B match no characters, so they neither form a term nor separate two.
      if (next !== 'b' && next !== 'B') pushTerm({ unbounded: false, wild: WILD_ESCAPES.has(next) });
      i += 1;
    } else if (char === '[') {
      const classStart = i;
      i += 1;
      while (i < pattern.length && pattern[i] !== ']') i += pattern[i] === '\\' ? 2 : 1;
      const body = pattern.slice(classStart + 1, i);
      pushTerm({ unbounded: false, wild: body.startsWith('^') || /\\[SWD]/.test(body) });
    } else if (char === '(') {
      // Skip a group modifier such as `?:`, `?=`, `?<!` or `?<name>`: it matches nothing itself.
      const modifier = /^\?(?:<[A-Za-z_$][\w$]*>|<?[=!]|:)/.exec(pattern.slice(i + 1))?.[0] ?? '';
      groups.push({ risky: false, lookaround: /[=!]$/.test(modifier), contents: { unbounded: false, wild: false }, last, beforeLast });
      last = null;
      beforeLast = null;
      i += modifier.length;
    } else if (char === '|') {
      const top = groups[groups.length - 1];
      if (top) top.risky = true;
      last = null;
      beforeLast = null;
    } else if (char === ')') {
      const group = groups.pop();
      const next = pattern[i + 1];
      const repeated = next === '*' || next === '+' || (next === '{' && repeatCount(pattern.slice(i + 1)) > 1);
      if (group?.risky && repeated) return 'nested quantifiers or quantified alternation can backtrack catastrophically';
      if (group?.risky) {
        const parent = groups[groups.length - 1];
        if (parent) parent.risky = true;
      }
      if (group) {
        last = group.last;
        beforeLast = group.beforeLast;
        if (group.lookaround) continue;
        pushTerm({ ...group.contents });
        if (adjacentWildcards()) return ADJACENT_WILDCARD_REASON;
      }
    } else if (char === '*' || char === '+') {
      const rejection = markUnbounded();
      if (rejection) return rejection;
    } else if (char === '{' && QUANTIFIER_BRACE.test(pattern.slice(i))) {
      const rejection = repeatCount(pattern.slice(i)) > 99 ? markUnbounded() : null;
      if (rejection) return rejection;
      i = pattern.indexOf('}', i);
    } else if (char === '?' || ZERO_WIDTH.has(char)) {
      // An optional or lazy marker, or an anchor: neither adds a term.
    } else {
      pushTerm({ unbounded: false, wild: char === '.' });
    }
  }
  return unbounded > MAX_UNBOUNDED_QUANTIFIERS ? `more than ${MAX_UNBOUNDED_QUANTIFIERS} unbounded quantifiers` : null;
}

const ADJACENT_WILDCARD_REASON = 'adjacent unbounded quantifiers next to a wildcard can backtrack catastrophically';

/** Maximum repetitions a leading `{n}`, `{n,}` or `{n,m}` allows; 0 when the text is not a quantifier. */
function repeatCount(text: string): number {
  const range = /^\{(\d+)(,(\d*))?\}/.exec(text);
  if (!range) return 0;
  if (range[2] === undefined) return Number(range[1]);
  return range[3] === '' ? Infinity : Number(range[3]);
}
