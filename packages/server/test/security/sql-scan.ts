import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Static extraction of the SQL statements the server prepares, for the tenant-isolation scan.
 *
 * The scan works on source text rather than on executed queries because the point is to catch an
 * unscoped statement in review, before any test happens to exercise it. It is deliberately a
 * heuristic: it reads every string and template literal in a file that prepares SQL, inlines
 * same-file string constants used in `${...}` interpolations (so `const JOIN = '...'` fragments
 * count), and keeps the literals that read as a complete statement. Anything it cannot resolve
 * stays visible as a `${...}` marker so a reviewer sees it in the failure message.
 */

/** One SQL statement found in server source. */
export interface ScannedStatement {
  /** Path relative to the server package root, e.g. `src/repos/project.ts`. */
  readonly file: string;
  /** 1-based line of the literal's opening quote. */
  readonly line: number;
  /** The statement with comments removed and whitespace collapsed; case is preserved. */
  readonly sql: string;
  /**
   * Set when the statement was synthesised from a `BaseRepo` method that the named subclass
   * inherits, because `${this.table}` hides the table from a plain text scan.
   */
  readonly inheritedBy?: string;
}

interface Literal {
  readonly start: number;
  readonly line: number;
  /** Template text with interpolations kept as `${expr}`; plain strings verbatim. */
  readonly text: string;
}

const SQL_STATEMENT = /^\s*(?:select\b[\s\S]*\bfrom\b|with\b[\s\S]*\bas\s*\(|update\s+\w+\s+set\b|delete\s+from\b|insert\s+(?:or\s+\w+\s+)?into\b|replace\s+into\b)/i;

/** Characters after which a `/` starts a regular expression literal rather than a division. */
const REGEX_PRECEDERS = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^', '']);

/**
 * Splits TypeScript source into its string and template literals. Comments are skipped and
 * regular expression literals are stepped over, because a quote inside either would otherwise
 * derail the tokenizer. Nested templates inside `${...}` are kept as raw text of the outer one.
 */
function literalsOf(source: string): Literal[] {
  const literals: Literal[] = [];
  let line = 1;
  let i = 0;
  let previous = '';
  const advance = (to: number): void => {
    for (let k = i; k < to; k++) if (source[k] === '\n') line++;
    i = to;
  };
  while (i < source.length) {
    const ch = source[i] ?? '';
    const next = source[i + 1] ?? '';
    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      advance(end === -1 ? source.length : end);
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      advance(end === -1 ? source.length : end + 2);
      continue;
    }
    if (ch === '/' && REGEX_PRECEDERS.has(previous)) {
      advance(skipRegex(source, i));
      previous = '/';
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const startLine = line;
      const end = skipQuoted(source, i, ch);
      literals.push({ start: i, line: startLine, text: unescape(source.slice(i + 1, end - 1)) });
      advance(end);
      previous = ch;
      continue;
    }
    if (ch === '`') {
      const startLine = line;
      const end = skipTemplate(source, i);
      literals.push({ start: i, line: startLine, text: source.slice(i + 1, end - 1) });
      advance(end);
      previous = ch;
      continue;
    }
    if (!/\s/.test(ch)) previous = /[\w$)\]]/.test(ch) ? 'x' : ch;
    advance(i + 1);
  }
  return literals;
}

function unescape(text: string): string {
  return text.replace(/\\(.)/g, '$1');
}

function skipQuoted(source: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < source.length && source[i] !== quote && source[i] !== '\n') i += source[i] === '\\' ? 2 : 1;
  return i + 1;
}

function skipRegex(source: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < source.length && source[i] !== '\n') {
    const ch = source[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) break;
    i++;
  }
  return i + 1;
}

/** Index just past the closing backtick, honouring `${...}` blocks that hold their own strings. */
function skipTemplate(source: string, start: number): number {
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '`') return i + 1;
    if (ch === '$' && source[i + 1] === '{') {
      let depth = 1;
      i += 2;
      while (i < source.length && depth > 0) {
        const inner = source[i];
        if (inner === '{') depth++;
        else if (inner === '}') depth--;
        else if (inner === '`') { i = skipTemplate(source, i); continue; }
        else if (inner === '\'' || inner === '"') { i = skipQuoted(source, i, inner); continue; }
        i++;
      }
      continue;
    }
    i++;
  }
  return i;
}

/** `const NAME = 'literal'` (or a template) declared anywhere in the file, by literal start. */
function constantsOf(source: string, literals: readonly Literal[]): Map<string, string> {
  const constants = new Map<string, string>();
  for (const literal of literals) {
    const before = source.slice(Math.max(0, literal.start - 120), literal.start);
    const match = /(?:const|let)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*string)?\s*=\s*$/.exec(before);
    if (match?.[1]) constants.set(match[1], literal.text);
  }
  return constants;
}

/** Replaces `${NAME}` with same-file string constants, a few levels deep for nested fragments. */
function inline(text: string, constants: ReadonlyMap<string, string>): string {
  let current = text;
  for (let depth = 0; depth < 4; depth++) {
    const replaced = current.replace(/\$\{\s*([A-Za-z_$][\w$]*)\s*\}/g, (whole, name: string) => constants.get(name) ?? whole);
    if (replaced === current) break;
    current = replaced;
  }
  return current;
}

/** Comments out, whitespace collapsed: the form allowlist entries are written in. */
export function normalizeSql(sql: string): string {
  return sql.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ').trim();
}

/** Every `.ts` file under `dir`, recursively. */
function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return tsFiles(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

const PREPARE_CALL = /\.prepare\s*[<(]/;

/**
 * Statements in every server source file that prepares SQL: all of `src/repos/` plus any other
 * `src/` file that calls `.prepare(`. Literals that are not complete statements (fragments,
 * messages) are dropped after constant inlining.
 */
export function scanStatements(serverRoot: string): ScannedStatement[] {
  const repoDir = join(serverRoot, 'src', 'repos');
  const statements: ScannedStatement[] = [];
  for (const path of tsFiles(join(serverRoot, 'src'))) {
    const source = readFileSync(path, 'utf8');
    if (!path.startsWith(repoDir) && !PREPARE_CALL.test(source)) continue;
    const literals = literalsOf(source);
    const constants = constantsOf(source, literals);
    const file = relative(serverRoot, path);
    for (const literal of literals) {
      const sql = normalizeSql(inline(literal.text, constants));
      if (SQL_STATEMENT.test(sql)) statements.push({ file, line: literal.line, sql });
    }
  }
  return [...statements, ...inheritedBaseStatements(serverRoot, statements)];
}

const BASE_METHODS = ['findById', 'findMany', 'delete'] as const;

/**
 * `BaseRepo` names its table through `${this.table}`, which a text scan cannot see. For each
 * subclass, re-emit the base statements of every base method the subclass does not override, with
 * the table substituted, so an inherited unscoped `findById`/`findMany`/`delete` is still checked.
 */
function inheritedBaseStatements(serverRoot: string, statements: readonly ScannedStatement[]): ScannedStatement[] {
  const baseFile = join('src', 'repos', 'base.ts');
  const base = statements.filter((statement) => statement.file === baseFile && statement.sql.includes('${this.table}'));
  const baseSource = readFileSync(join(serverRoot, baseFile), 'utf8').split('\n');
  const methodOfLine = (line: number): string | undefined => {
    for (let k = line - 1; k >= 0; k--) {
      const match = /^\s{2}(\w+)\s*\(/.exec(baseSource[k] ?? '');
      if (match?.[1]) return match[1];
    }
    return undefined;
  };
  const inherited: ScannedStatement[] = [];
  for (const path of tsFiles(join(serverRoot, 'src', 'repos'))) {
    const source = readFileSync(path, 'utf8');
    const classes = source.split(/\n(?=(?:export\s+)?class\s)/);
    for (const body of classes) {
      if (!/extends\s+BaseRepo\b/.test(body)) continue;
      const table = /super\(\s*\w+\s*,\s*'(\w+)'\s*\)/.exec(body)?.[1];
      const className = /class\s+(\w+)/.exec(body)?.[1];
      if (!table || !className) continue;
      for (const statement of base) {
        const method = methodOfLine(statement.line);
        if (!method || !(BASE_METHODS as readonly string[]).includes(method)) continue;
        if (new RegExp(`^\\s+(?:override\\s+)?${method}\\s*\\(`, 'm').test(body)) continue;
        inherited.push({
          ...statement,
          sql: statement.sql.replaceAll('${this.table}', table),
          inheritedBy: `${relative(serverRoot, path)} ${className}.${method}`,
        });
      }
    }
  }
  return inherited;
}

/** How the scan decides scoping for one table: the words that count as an organization filter. */
export interface ScopeRule {
  /** Columns whose mention scopes a statement on this table. */
  readonly scopingColumns: readonly string[];
}

const TABLE_REFERENCE = /\b(?:from|join|update)\s+([a-z_][a-z0-9_]*)/g;
const ORGANIZATION_COLUMNS = ['org_id', 'organization_id', 'organisation_id'];

/**
 * Tables in `rules` that the statement reads, updates or deletes without naming any of their
 * scoping columns.
 *
 * The rule is a word test, chosen because it is simple to explain and to review:
 * - a table is "touched" when it follows FROM, JOIN or UPDATE (string literals are blanked first,
 *   so `'... from ...'` inside SQL text does not count). Plain `INSERT ... VALUES` touches nothing;
 *   `INSERT ... SELECT` touches what it selects from.
 * - the statement is scoped for that table when, after the select list (from the first FROM) or
 *   for UPDATE after the first WHERE, it names one of the table's scoping columns, or any
 *   organization column (`org_id`, `organization_id`, `organisation_id`), as a whole word. That
 *   accepts a join or `EXISTS` that reaches the organization, and a parent-link filter whose
 *   parent the caller has already checked.
 * It does not prove the bound value is the caller's organization; that is what review of the
 * allowlist and the route tests are for.
 */
export function unscopedTables(sql: string, rules: ReadonlyMap<string, ScopeRule>): string[] {
  const text = sql.toLowerCase().replace(/'(?:[^']|'')*'/g, "''");
  const touched = new Set<string>();
  for (const match of text.matchAll(TABLE_REFERENCE)) {
    const table = match[1];
    if (table && rules.has(table)) touched.add(table);
  }
  if (touched.size === 0) return [];
  const filterStart = /^\s*update\b/.test(text) ? text.search(/\bwhere\b/) : text.search(/\bfrom\b/);
  const filter = filterStart === -1 ? '' : text.slice(filterStart);
  const names = (word: string): boolean => new RegExp(`\\b${word}\\b`).test(filter);
  return [...touched].filter((table) => {
    const rule = rules.get(table);
    return !rule || ![...rule.scopingColumns, ...ORGANIZATION_COLUMNS].some(names);
  });
}
