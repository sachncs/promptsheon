import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ACCESS_MATRIX } from '../../src/policy/access-matrix.js';

/** The CLI and SDK sources whose requests must name a route the server registers. */
const CLIENT_SOURCES = [
  '../../../cli/src/commands.ts',
  '../../../sdk/src/index.ts',
] as const;

interface ClientRequest {
  source: string;
  method: string;
  path: string;
}

/** The literal at `start` (a quote or backtick), with each `${…}` kept whole, however nested. */
function literalAt(text: string, start: number): string {
  const quote = text[start];
  let depth = 0;
  for (let i = start + 1; i < text.length; i += 1) {
    if (depth === 0 && text[i] === quote) return text.slice(start + 1, i);
    if (text.startsWith('${', i)) { depth += 1; i += 1; continue; }
    if (depth > 0 && text[i] === '{') depth += 1;
    if (depth > 0 && text[i] === '}') depth -= 1;
  }
  throw new Error(`unterminated literal at ${start}`);
}

/**
 * A request path as an access-matrix pattern: a `${…}` that is a whole segment becomes `*`; one
 * glued onto literal text (a query string such as `${query ? `?${query}` : ''}`) is dropped.
 */
function routePattern(literal: string): string {
  let out = '';
  for (let i = 0; i < literal.length; i += 1) {
    if (!literal.startsWith('${', i)) { out += literal[i]; continue; }
    let depth = 1;
    let j = i + 2;
    for (; j < literal.length && depth > 0; j += 1) {
      if (literal[j] === '{') depth += 1;
      if (literal[j] === '}') depth -= 1;
    }
    if (out.endsWith('/')) out += '*';
    i = j - 1;
  }
  return `/api${out.split('?')[0]}`;
}

/**
 * The path a request passes at `at`: a literal, or a name bound by the nearest `const` before the
 * request. Anything else cannot be checked, so it fails the test rather than being skipped.
 */
function pathAt(text: string, at: number, source: string): string {
  if (text[at] === "'" || text[at] === '`') return routePattern(literalAt(text, at));
  const name = /^[A-Za-z_$][\w$]*/.exec(text.slice(at))?.[0];
  const bindings = name ? [...text.slice(0, at).matchAll(new RegExp(`const ${name} = (['\`])`, 'g'))] : [];
  const binding = bindings.at(-1);
  if (!binding) throw new Error(`${source}: a request path at offset ${at} is neither a literal nor a const`);
  return routePattern(literalAt(text, binding.index + binding[0].length - 1));
}

function requestsOf(source: string): ClientRequest[] {
  const text = readFileSync(new URL(source, import.meta.url), 'utf8');
  const found: ClientRequest[] = [];
  for (const m of text.matchAll(/client\.(get|post)(?:<[^(]*>)?\(\s*/g)) {
    found.push({ source, method: m[1]!.toUpperCase(), path: pathAt(text, m.index + m[0].length, source) });
  }
  for (const m of text.matchAll(/method: '(GET|POST|PUT|PATCH|DELETE)',[^}]*?path: /gs)) {
    found.push({ source, method: m[1]!, path: pathAt(text, m.index + m[0].length, source) });
  }
  return found;
}

const served = new Set(Object.keys(ACCESS_MATRIX).map((key) => key.replace(/:[A-Za-z]+/g, '*')));
const requests = CLIENT_SOURCES.flatMap(requestsOf);

describe('CLI and SDK requests', () => {
  it('are found in every client source', () => {
    for (const source of CLIENT_SOURCES) {
      expect(requests.filter((request) => request.source === source).length, source).toBeGreaterThan(0);
    }
  });

  it('each name a route the server registers', () => {
    const unknown = requests.filter((request) => !served.has(`${request.method} ${request.path}`));
    expect(unknown).toEqual([]);
  });
});
