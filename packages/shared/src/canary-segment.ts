/**
 * Canary segment expressions: a small declarative language that says which
 * requests a canary release may serve. It is parsed, never evaluated as code.
 *
 * Grammar (keywords and attribute names are lowercase):
 *
 * ```
 * expression := or
 * or         := and ( "or" and )*
 * and        := unary ( "and" unary )*
 * unary      := "not" unary | primary
 * primary    := "(" expression ")" | attribute ( "==" | "!=" ) string
 *             | attribute "in" "[" string ( "," string )* "]"
 * attribute  := "organization" | "user" | "environment" | "header." name
 * name       := "x-segment-" [a-z0-9-]+          (at most 64 characters in all)
 * string     := '"' ( any character but '"' or '\', or '\"' or '\\' )* '"'
 * ```
 *
 * `organization`, `user` and `environment` are the requesting organization's
 * id, the requesting member's id and the environment the request named. Only
 * `x-segment-*` headers can be read, so credentials such as `authorization`
 * or `x-api-key` can never take part in a match. An attribute the request
 * does not carry equals nothing: `==` and `in` are false for it and `!=` is
 * true. Comparison is exact and case-sensitive.
 */

/** A request attribute a segment can test. */
export type CanarySegmentAttribute = 'organization' | 'user' | 'environment' | `header.${string}`;

/** A parsed segment expression. */
export type CanarySegment =
  | { readonly kind: 'compare'; readonly attribute: CanarySegmentAttribute; readonly operator: '==' | '!='; readonly value: string }
  | { readonly kind: 'in'; readonly attribute: CanarySegmentAttribute; readonly values: readonly string[] }
  | { readonly kind: 'not'; readonly operand: CanarySegment }
  | { readonly kind: 'and' | 'or'; readonly operands: readonly CanarySegment[] };

/** What a segment can see of one request. Header names are lowercase. */
export interface CanaryRequestContext {
  readonly organizationId?: string | undefined;
  readonly userId?: string | undefined;
  readonly environment?: string | undefined;
  readonly headers?: Readonly<Record<string, string | undefined>> | undefined;
}

/** A parsed expression, or why the source is not one and where (a 0-based character offset). */
export type CanarySegmentParse =
  | { readonly ok: true; readonly segment: CanarySegment }
  | { readonly ok: false; readonly message: string; readonly position: number };

/** The longest expression accepted, in characters. */
export const CANARY_SEGMENT_MAX_LENGTH = 1000;
/** The deepest nesting of `not` and parentheses accepted. */
export const CANARY_SEGMENT_MAX_DEPTH = 16;
/** The most values one `in` list may hold. */
export const CANARY_SEGMENT_MAX_LIST = 100;
/** The longest string literal accepted, in characters. */
export const CANARY_SEGMENT_MAX_VALUE_LENGTH = 256;
/** The prefix of every request header a segment may read. */
export const CANARY_SEGMENT_HEADER_PREFIX = 'x-segment-';

const HEADER_ATTRIBUTE = /^header\.(x-segment-[a-z0-9][a-z0-9-]*)$/;
const HEADER_NAME_MAX_LENGTH = 64;
const KEYWORDS = new Set(['and', 'or', 'not', 'in']);

type Token =
  | { kind: 'word'; text: string; at: number }
  | { kind: 'string'; text: string; at: number }
  | { kind: 'symbol'; text: '(' | ')' | '[' | ']' | ',' | '==' | '!='; at: number }
  | { kind: 'end'; at: number };

/** A parse failure, carried out of the recursive descent and turned into a {@link CanarySegmentParse}. */
class SegmentSyntaxError extends Error {
  constructor(message: string, readonly position: number) {
    super(message);
    this.name = 'SegmentSyntaxError';
  }
}

function describe(token: Token): string {
  if (token.kind === 'end') return 'the end of the expression';
  if (token.kind === 'string') return `the string "${token.text}"`;
  return `'${token.text}'`;
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  while (at < source.length) {
    const char = source[at]!;
    if (/\s/.test(char)) {
      at += 1;
      continue;
    }
    if (char === '(' || char === ')' || char === '[' || char === ']' || char === ',') {
      tokens.push({ kind: 'symbol', text: char, at });
      at += 1;
      continue;
    }
    if (char === '=' || char === '!') {
      if (source[at + 1] !== '=') throw new SegmentSyntaxError(`expected '${char}=' but found '${char}'`, at);
      tokens.push({ kind: 'symbol', text: char === '=' ? '==' : '!=', at });
      at += 2;
      continue;
    }
    if (char === '"') {
      const start = at;
      let text = '';
      at += 1;
      for (;;) {
        if (at >= source.length) throw new SegmentSyntaxError('unterminated string', start);
        const next = source[at]!;
        if (next === '"') break;
        if (next === '\\') {
          const escaped = source[at + 1];
          if (escaped !== '"' && escaped !== '\\') throw new SegmentSyntaxError('only \\" and \\\\ may be escaped in a string', at);
          text += escaped;
          at += 2;
          continue;
        }
        text += next;
        at += 1;
      }
      if (text.length > CANARY_SEGMENT_MAX_VALUE_LENGTH) {
        throw new SegmentSyntaxError(`a string may hold at most ${CANARY_SEGMENT_MAX_VALUE_LENGTH} characters`, start);
      }
      tokens.push({ kind: 'string', text, at: start });
      at += 1;
      continue;
    }
    const word = /^[A-Za-z_][A-Za-z0-9_.-]*/.exec(source.slice(at));
    if (!word) throw new SegmentSyntaxError(`unexpected character '${char}'`, at);
    tokens.push({ kind: 'word', text: word[0], at });
    at += word[0].length;
  }
  tokens.push({ kind: 'end', at: source.length });
  return tokens;
}

class Parser {
  private index = 0;
  private depth = 0;

  constructor(private readonly tokens: readonly Token[]) {}

  parse(): CanarySegment {
    const segment = this.or();
    const rest = this.peek();
    if (rest.kind !== 'end') throw new SegmentSyntaxError(`expected 'and', 'or' or the end of the expression but found ${describe(rest)}`, rest.at);
    return segment;
  }

  private peek(): Token {
    return this.tokens[this.index]!;
  }

  private next(): Token {
    const token = this.peek();
    if (token.kind !== 'end') this.index += 1;
    return token;
  }

  private isWord(text: string): boolean {
    const token = this.peek();
    return token.kind === 'word' && token.text === text;
  }

  private expectSymbol(text: string): void {
    const token = this.next();
    if (token.kind !== 'symbol' || token.text !== text) throw new SegmentSyntaxError(`expected '${text}' but found ${describe(token)}`, token.at);
  }

  private nested<T>(at: number, parse: () => T): T {
    this.depth += 1;
    if (this.depth > CANARY_SEGMENT_MAX_DEPTH) throw new SegmentSyntaxError(`nesting is limited to ${CANARY_SEGMENT_MAX_DEPTH} levels`, at);
    try {
      return parse();
    } finally {
      this.depth -= 1;
    }
  }

  private or(): CanarySegment {
    const operands = [this.and()];
    while (this.isWord('or')) {
      this.next();
      operands.push(this.and());
    }
    return operands.length === 1 ? operands[0]! : { kind: 'or', operands };
  }

  private and(): CanarySegment {
    const operands = [this.unary()];
    while (this.isWord('and')) {
      this.next();
      operands.push(this.unary());
    }
    return operands.length === 1 ? operands[0]! : { kind: 'and', operands };
  }

  private unary(): CanarySegment {
    if (this.isWord('not')) {
      const at = this.next().at;
      return this.nested(at, () => ({ kind: 'not', operand: this.unary() }));
    }
    return this.primary();
  }

  private primary(): CanarySegment {
    const token = this.peek();
    if (this.isSymbol('(')) {
      this.next();
      const inner = this.nested(token.at, () => this.or());
      this.expectSymbol(')');
      return inner;
    }
    const attribute = this.attribute();
    const operator = this.next();
    if (operator.kind === 'symbol' && (operator.text === '==' || operator.text === '!=')) {
      return { kind: 'compare', attribute, operator: operator.text, value: this.string() };
    }
    if (operator.kind === 'word' && operator.text === 'in') return { kind: 'in', attribute, values: this.list() };
    throw new SegmentSyntaxError(`expected '==', '!=' or 'in' but found ${describe(operator)}`, operator.at);
  }

  private attribute(): CanarySegmentAttribute {
    const token = this.next();
    if (token.kind !== 'word' || KEYWORDS.has(token.text)) {
      throw new SegmentSyntaxError(`expected an attribute (organization, user, environment or header.x-segment-...) but found ${describe(token)}`, token.at);
    }
    if (token.text === 'organization' || token.text === 'user' || token.text === 'environment') return token.text;
    const header = HEADER_ATTRIBUTE.exec(token.text)?.[1];
    if (header !== undefined && header.length <= HEADER_NAME_MAX_LENGTH) return `header.${header}`;
    if (token.text.startsWith('header.')) {
      throw new SegmentSyntaxError(
        `only lowercase request headers named ${CANARY_SEGMENT_HEADER_PREFIX}... (at most ${HEADER_NAME_MAX_LENGTH} characters) may be matched, e.g. header.x-segment-cohort`,
        token.at,
      );
    }
    throw new SegmentSyntaxError(`unknown attribute '${token.text}'; use organization, user, environment or header.x-segment-...`, token.at);
  }

  private string(): string {
    const token = this.next();
    if (token.kind !== 'string') throw new SegmentSyntaxError(`expected a double-quoted string but found ${describe(token)}`, token.at);
    return token.text;
  }

  private isSymbol(text: string): boolean {
    const token = this.peek();
    return token.kind === 'symbol' && token.text === text;
  }

  private list(): string[] {
    this.expectSymbol('[');
    const values = [this.string()];
    while (this.isSymbol(',')) {
      const comma = this.next();
      if (values.length >= CANARY_SEGMENT_MAX_LIST) throw new SegmentSyntaxError(`a list may hold at most ${CANARY_SEGMENT_MAX_LIST} values`, comma.at);
      values.push(this.string());
    }
    this.expectSymbol(']');
    return values;
  }
}

/**
 * Parses a segment expression. Never throws: a source that is not an
 * expression comes back with a message and the offset it went wrong at.
 */
export function parseCanarySegment(source: string): CanarySegmentParse {
  if (source.length > CANARY_SEGMENT_MAX_LENGTH) {
    return { ok: false, message: `the expression may hold at most ${CANARY_SEGMENT_MAX_LENGTH} characters`, position: CANARY_SEGMENT_MAX_LENGTH };
  }
  if (source.trim() === '') return { ok: false, message: 'the expression is empty; leave it out to target all traffic', position: 0 };
  try {
    return { ok: true, segment: new Parser(tokenize(source)).parse() };
  } catch (error) {
    if (error instanceof SegmentSyntaxError) return { ok: false, message: error.message, position: error.position };
    throw error;
  }
}

/** Describes a failed parse as one line: the message and where it went wrong. */
export function describeCanarySegmentError(failure: { message: string; position: number }): string {
  return `${failure.message} (at character ${failure.position + 1})`;
}

function valueOf(attribute: CanarySegmentAttribute, context: CanaryRequestContext): string | undefined {
  switch (attribute) {
    case 'organization': return context.organizationId;
    case 'user': return context.userId;
    case 'environment': return context.environment;
    default: return context.headers?.[attribute.slice('header.'.length)];
  }
}

/** Whether a request matches a parsed segment. Deterministic: the same segment and request always agree. */
export function matchesCanarySegment(segment: CanarySegment, context: CanaryRequestContext): boolean {
  switch (segment.kind) {
    case 'compare': {
      const value = valueOf(segment.attribute, context);
      const equal = value !== undefined && value === segment.value;
      return segment.operator === '==' ? equal : !equal;
    }
    case 'in': {
      const value = valueOf(segment.attribute, context);
      return value !== undefined && segment.values.includes(value);
    }
    case 'not': return !matchesCanarySegment(segment.operand, context);
    case 'and': return segment.operands.every((operand) => matchesCanarySegment(operand, context));
    case 'or': return segment.operands.some((operand) => matchesCanarySegment(operand, context));
  }
}
