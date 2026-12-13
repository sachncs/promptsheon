#!/usr/bin/env node

/**
 * Requirements ledger: links every product surface the code exposes to the
 * tests, Playwright journeys and eval reports that prove it works.
 *
 *   node scripts/requirements-ledger.mjs generate   rewrite docs/requirements/ledger.{json,md}
 *   node scripts/requirements-ledger.mjs check      the CI gate; exits 1 on any problem below
 *
 * Surfaces are derived from the code, never declared: every Fastify route file
 * (and each endpoint in it), every App Router page, every agent group, the
 * model-provider layer, every scheduler module, the CLI and the SDK.
 * docs/requirements/requirements.json assigns each surface to exactly one
 * requirement and cites the eval reports behind it. Evidence is derived from
 * the tests themselves:
 *
 * - an endpoint is exercised by a test or journey that sends a request with
 *   its method to a URL matching its path (a template expression counts as one
 *   path segment; a call whose method cannot be read counts as GET);
 * - a page is exercised by a journey that navigates to its URL or waits for it;
 * - a module is exercised by a test that imports one of its files;
 * - a cited eval report must exist under packages/server/evals/results and
 *   contain a results table.
 *
 * Test helpers a test imports from a test directory count as part of that
 * test, so a shared route list or seeding helper is attributed to every test
 * that uses it, and to no other.
 *
 * `check` fails when a surface has no requirement, a requirement names a
 * surface that no longer exists, an endpoint, page or module has no evidence
 * and is not listed in its requirement's `unevidenced` register, a listed gap
 * has gained evidence (so the register only shrinks), a requirement has no
 * evidence at all (the register cannot excuse that), or the committed ledger
 * differs from a fresh generation.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { filesUnder, frontendRoutes, routeInventory } from './generate-inventory.mjs';

const repositoryRoot = resolve(import.meta.dirname, '..');
const requirementsPath = 'docs/requirements/requirements.json';
const ledgerJsonPath = 'docs/requirements/ledger.json';
const ledgerMarkdownPath = 'docs/requirements/ledger.md';
const evalResultsDirectory = 'packages/server/evals/results/';
const requirementIdPattern = /^REQ-[A-Z0-9]+(?:-[A-Z0-9]+)*$/;
const templatePlaceholder = '{}';

/** Where tests live. `kind` is the evidence column a match is reported under. */
const testSuites = [
  { kind: 'test', root: 'packages/server/test', suffix: '.test.ts' },
  { kind: 'test', root: 'packages/server/src', suffix: '.test.ts' },
  { kind: 'test', root: 'packages/shared/src', suffix: '.test.ts' },
  { kind: 'test', root: 'packages/cli/test', suffix: '.test.ts' },
  { kind: 'test', root: 'packages/sdk/test', suffix: '.test.ts' },
  { kind: 'journey', root: 'frontend/tests', suffix: '.spec.ts' },
];

/** Imported files inside these directories are test support, read as part of the importing test. */
const testSupportPattern = /(^|\/)(test|tests)\//;

const segments = (path) => path.split('/').filter(Boolean);
const read = (file) => readFileSync(join(repositoryRoot, file), 'utf8');

// ---------------------------------------------------------------------------
// Surfaces derived from the code
// ---------------------------------------------------------------------------

function apiSurfaces() {
  const byFile = new Map();
  for (const route of routeInventory()) {
    const id = `api:${route.file.replace(/^packages\/server\/src\/(routes\/)?/, '').replace(/\.ts$/, '')}`;
    if (!byFile.has(id)) byFile.set(id, { id, kind: 'api', location: route.file, endpoints: [] });
    byFile.get(id).endpoints.push({ method: route.method, path: route.path });
  }
  return [...byFile.values()];
}

function pageSurfaces() {
  return frontendRoutes().map(({ file, route }) => ({ id: `page:${route}`, kind: 'page', location: file, route }));
}

function moduleSurface(id, location, files) {
  return { id: `module:${id}`, kind: 'module', location, files: new Set(files) };
}

function moduleSurfaces() {
  const sourceFiles = (directory) => filesUnder(directory, '.ts').filter((file) => !file.endsWith('.test.ts'));
  const surfaces = [];

  const agentsRoot = 'packages/server/src/agents';
  const agentFiles = sourceFiles(agentsRoot);
  const groups = new Map();
  for (const file of agentFiles) {
    const rest = file.slice(agentsRoot.length + 1);
    const group = rest.includes('/') ? rest.split('/')[0] : '';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(file);
  }
  for (const [group, files] of groups) {
    const id = group ? `server/agents/${group}` : 'server/agents';
    surfaces.push(moduleSurface(id, group ? `${agentsRoot}/${group}` : `${agentsRoot}/*.ts`, files));
  }

  surfaces.push(moduleSurface('server/llm', 'packages/server/src/llm', sourceFiles('packages/server/src/llm')));
  for (const file of sourceFiles('packages/server/src/scheduler')) {
    const name = file.replace(/^packages\/server\/src\/scheduler\//, '').replace(/\.ts$/, '');
    surfaces.push(moduleSurface(`server/scheduler/${name}`, file, [file]));
  }
  surfaces.push(moduleSurface('cli', 'packages/cli/src', sourceFiles('packages/cli/src')));
  surfaces.push(moduleSurface('sdk', 'packages/sdk/src', sourceFiles('packages/sdk/src')));
  return surfaces;
}

// ---------------------------------------------------------------------------
// Reading tests
// ---------------------------------------------------------------------------

function resolveImport(fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  const base = join(dirname(fromFile), specifier);
  const stem = base.replace(/\.(m?js|tsx?)$/, '');
  const candidates = [base, `${stem}.ts`, `${stem}.tsx`, join(base, 'index.ts')];
  const hit = candidates.find((candidate) => existsSync(join(repositoryRoot, candidate)) && /\.(tsx?|mjs|js)$/.test(candidate));
  return hit ? relative(repositoryRoot, join(repositoryRoot, hit)) : null;
}

function importsOf(file, source) {
  const pattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])([^'"\n]+)\1/g;
  return [...source.matchAll(pattern)]
    .map((match) => resolveImport(file, match[2]))
    .filter((target) => target !== null);
}

const httpMethods = 'GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS';
const methodBefore = [
  new RegExp(`(?:^|[^\\w$])(${httpMethods}|del)\\s*\\(\\s*$`, 'i'),
  new RegExp(`['"](${httpMethods})['"]\\s*,\\s*$`),
];
const methodProperty = new RegExp(`\\bmethod(?:\\s*:|\\(\\)\\s*===)\\s*['"](${httpMethods})['"]`, 'i');
const routeRegistration = /^\s*,\s*(?:async\b|function\b|\()/;

/**
 * The HTTP method a URL literal is sent with, read from the call around it:
 * `inject({ method: 'PUT', url })`, `request.post(url)`, a local `post(url)` helper,
 * `call('DELETE', url)` or a `response.request().method() === 'POST'` wait.
 * Null when the call does not say, which matches any method.
 */
function methodAround(before, after) {
  for (const pattern of methodBefore) {
    const match = before.match(pattern);
    if (match) return match[1].toUpperCase() === 'DEL' ? 'DELETE' : match[1].toUpperCase();
  }
  const objectStart = Math.max(before.lastIndexOf('{'), before.lastIndexOf(';'));
  const ahead = after.split(/[};]/)[0];
  const match = (objectStart >= 0 ? before.slice(objectStart) : '').match(methodProperty) ?? ahead.match(methodProperty);
  return match ? match[1].toUpperCase() : null;
}

/**
 * URL paths a source file sends requests to or navigates to. Template
 * expressions become one placeholder segment. Route patterns (`:param`),
 * globs used to mock the network (`**\/api/...`) and handler registrations
 * (`app.get('/x', async ...)`) are not calls, so they are skipped.
 */
function pathLiterals(source) {
  const paths = [];
  for (const match of source.matchAll(/'(\/[^'\n]*)'|"(\/[^"\n]*)"|`([^`]*)`/g)) {
    // An expression glued onto literal text at the end (`/api/runs${query}`) can only
    // add a query string or suffix, not a whole segment, so it is dropped.
    let text = match[1] ?? match[2] ?? match[3].replace(/([^/}])\$\{[^}]*\}$/, '$1').replace(/\$\{[^}]*\}/g, templatePlaceholder);
    if (text.includes('*')) continue;
    const apiIndex = text.search(/\/(api|v1)\//);
    if (apiIndex > 0) text = text.slice(apiIndex);
    else if (text.startsWith(`${templatePlaceholder}/`)) text = text.slice(templatePlaceholder.length);
    if (!text.startsWith('/') || /\s/.test(text)) continue;
    const path = text.replace(/[?#].*$/, '').replace(/(.)\/+$/, '$1');
    if (segments(path).some((segment) => segment.startsWith(':'))) continue;
    const before = source.slice(Math.max(0, match.index - 300), match.index);
    const after = source.slice(match.index + match[0].length, match.index + match[0].length + 300);
    if (methodBefore[0].test(before) && routeRegistration.test(after)) continue;
    paths.push({ path, method: methodAround(before, after) });
  }
  for (const match of source.matchAll(/\b(?:toHaveURL|waitForURL)\(\s*\/((?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+)\/[a-z]*/g)) {
    const path = urlPatternPath(match[1]);
    if (path) paths.push({ path, method: 'GET' });
  }
  return paths;
}

/**
 * The path a Playwright URL assertion such as `toHaveURL(/\/app\/intents\/[0-9a-f-]{36}$/)`
 * waits for. A segment written as a pattern becomes the placeholder, so it
 * proves a parameterised page; a pattern spanning segments proves nothing.
 */
function urlPatternPath(regexSource) {
  const text = regexSource
    .replace(/\[(?:\\.|[^\]\\])*\]/g, '[]')
    .replace(/\\\?.*$/, '')
    .replace(/^\^/, '')
    .replace(/\$$/, '')
    .replace(/\\\//g, '/');
  if (!text.startsWith('/') || /[|()]/.test(text)) return null;
  const parts = segments(text).map((segment) => (/[\\[\]{}*+?.^$]/.test(segment) ? templatePlaceholder : segment));
  return `/${parts.join('/')}`;
}

/** A test file plus the test-support files it reaches through relative imports. */
function readTest(file, suiteKind) {
  const seen = new Set();
  const productImports = new Set();
  const literals = [];
  const visit = (current) => {
    if (seen.has(current)) return;
    seen.add(current);
    const source = read(current);
    literals.push(...pathLiterals(source));
    for (const target of importsOf(current, source)) {
      if (testSupportPattern.test(target)) visit(target);
      else productImports.add(target);
    }
  };
  visit(file);
  const unique = new Map(literals.map((literal) => [`${literal.method ?? '*'} ${literal.path}`, literal]));
  return { file, kind: suiteKind, literals: [...unique.values()], productImports };
}

function collectTests() {
  return testSuites.flatMap((suite) =>
    filesUnder(suite.root, suite.suffix).map((file) => readTest(file, suite.kind)),
  );
}

// ---------------------------------------------------------------------------
// Matching evidence
// ---------------------------------------------------------------------------

const wildcardCost = 1000;

/**
 * How loosely a route pattern matches a literal path: one point per parameter
 * segment and many for a trailing wildcard, or -1 when it does not match.
 * Supports Fastify `*`, Next.js catch-all `:name*` and optional catch-all
 * `:[...name]` as the inventory writes them.
 */
function matchCost(patternPath, literalPath) {
  const pattern = segments(patternPath);
  const literal = segments(literalPath);
  const last = pattern.at(-1) ?? '';
  const minimumTail = last === '*' || /^:[^[].*\*$/.test(last) ? 1 : /^:\[\.\.\..+\]$/.test(last) ? 0 : null;
  const fixed = minimumTail === null ? pattern : pattern.slice(0, -1);
  if (minimumTail === null ? literal.length !== pattern.length : literal.length < fixed.length + minimumTail) return -1;
  let cost = minimumTail === null ? 0 : wildcardCost;
  for (const [index, expected] of fixed.entries()) {
    if (expected.startsWith(':')) cost += 1;
    else if (expected !== literal[index]) return -1;
  }
  return cost;
}

/** The most specific patterns matching a literal (lowest cost), so `/x/validate` does not also prove `/x/:id`. */
function bestMatches(candidates, literalPath, patternOf) {
  let best = Number.POSITIVE_INFINITY;
  let winners = [];
  for (const candidate of candidates) {
    const cost = matchCost(patternOf(candidate), literalPath);
    if (cost < 0 || cost > best) continue;
    if (cost < best) winners = [];
    best = cost;
    winners.push(candidate);
  }
  return winners;
}

function addEvidence(map, key, test) {
  if (!map.has(key)) map.set(key, { test: new Set(), journey: new Set() });
  map.get(key)[test.kind].add(test.file);
}

const endpointKey = (method, path) => `${method} ${path}`;

/**
 * Attributes each test to the endpoints, pages and modules it exercises. A
 * literal sent without a readable method counts as GET, the default of
 * Fastify `inject`, `fetch` and navigation, so evidence is never overstated.
 */
function deriveEvidence(surfaces, tests) {
  const endpoints = surfaces.filter((s) => s.kind === 'api').flatMap((s) => s.endpoints);
  const pagePaths = surfaces.filter((s) => s.kind === 'page').map((s) => s.route);
  const byEndpoint = new Map();
  const byPage = new Map();
  const byModule = new Map();
  const moduleOf = new Map();
  for (const surface of surfaces.filter((s) => s.kind === 'module')) {
    for (const file of surface.files) moduleOf.set(file, surface.id);
  }

  for (const test of tests) {
    for (const literal of test.literals) {
      const method = literal.method ?? 'GET';
      const sameMethod = endpoints.filter((endpoint) => endpoint.method === method);
      for (const endpoint of bestMatches(sameMethod, literal.path, (e) => e.path)) {
        addEvidence(byEndpoint, endpointKey(endpoint.method, endpoint.path), test);
      }
      if (test.kind === 'journey' && method === 'GET') {
        for (const route of bestMatches(pagePaths, literal.path, (p) => p)) addEvidence(byPage, route, test);
      }
    }
    for (const target of test.productImports) {
      const surface = moduleOf.get(target);
      if (surface) addEvidence(byModule, surface, test);
    }
  }
  return { byEndpoint, byPage, byModule };
}

// ---------------------------------------------------------------------------
// Requirements and ledger
// ---------------------------------------------------------------------------

const requirementFields = new Set(['id', 'statement', 'surfaces', 'evals', 'unevidenced']);
const isStringArray = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');

function loadRequirements(errors) {
  let document;
  try {
    document = JSON.parse(read(requirementsPath));
  } catch (error) {
    errors.push(`${requirementsPath}: cannot be read as JSON (${error instanceof Error ? error.message : String(error)})`);
    return [];
  }
  if (!Array.isArray(document?.requirements)) {
    errors.push(`${requirementsPath}: expected a "requirements" array`);
    return [];
  }
  const seen = new Set();
  const valid = [];
  for (const [index, entry] of document.requirements.entries()) {
    const problems = [];
    if (typeof entry?.id !== 'string' || !requirementIdPattern.test(entry.id)) problems.push('id must match REQ-UPPER-CASE');
    else if (seen.has(entry.id)) problems.push(`duplicate id ${entry.id}`);
    if (typeof entry?.statement !== 'string' || entry.statement.trim().length < 10) problems.push('statement must be a sentence');
    if (!isStringArray(entry?.surfaces) || entry.surfaces.length === 0) problems.push('surfaces must be a non-empty array of surface ids');
    if (!isStringArray(entry?.evals)) problems.push('evals must be an array of report paths');
    if (entry?.unevidenced !== undefined && !isStringArray(entry.unevidenced)) problems.push('unevidenced must be an array of evidence keys');
    const extra = Object.keys(entry ?? {}).filter((key) => !requirementFields.has(key));
    if (extra.length > 0) problems.push(`unknown field(s) ${extra.join(', ')}`);
    if (problems.length > 0) {
      errors.push(`${requirementsPath} requirements[${index}]: ${problems.join('; ')}`);
      continue;
    }
    seen.add(entry.id);
    valid.push({ ...entry, unevidenced: entry.unevidenced ?? [] });
  }
  return valid;
}

function validateEval(path, errors, requirementId) {
  if (!path.startsWith(evalResultsDirectory) || !path.endsWith('.md') || path.includes('..')) {
    errors.push(`${requirementId}: eval evidence ${path} must be a .md report under ${evalResultsDirectory}`);
    return false;
  }
  if (!existsSync(join(repositoryRoot, path))) {
    errors.push(`${requirementId}: eval evidence ${path} does not exist`);
    return false;
  }
  if (!/^\|.*\|\s*$/m.test(read(path))) {
    errors.push(`${requirementId}: eval evidence ${path} contains no results table`);
    return false;
  }
  return true;
}

const sorted = (values) => [...values].sort();
const emptyEvidence = { test: new Set(), journey: new Set() };

/**
 * The units a surface is proved by, each with a key that `unevidenced` can
 * name: every endpoint of a route file (`GET /api/x`), a page or module by its
 * surface id. Pages need a journey; endpoints and modules accept a test or a journey.
 */
function evidenceUnits(surface, evidence) {
  if (surface.kind === 'api') {
    return surface.endpoints.map((endpoint) => {
      const key = endpointKey(endpoint.method, endpoint.path);
      const found = evidence.byEndpoint.get(key) ?? emptyEvidence;
      return { key, found, proven: found.test.size + found.journey.size > 0, need: 'a test or journey that calls it' };
    });
  }
  if (surface.kind === 'page') {
    const found = evidence.byPage.get(surface.route) ?? emptyEvidence;
    return [{ key: surface.id, found, proven: found.journey.size > 0, need: 'a Playwright journey that visits it' }];
  }
  const found = evidence.byModule.get(surface.id) ?? emptyEvidence;
  return [{ key: surface.id, found, proven: found.test.size + found.journey.size > 0, need: 'a test that imports it' }];
}

function ledgerRequirement(requirement, surfaceById, owner, evidence, errors) {
  const evals = sorted(requirement.evals.filter((path) => validateEval(path, errors, requirement.id)));
  const acknowledged = new Set(requirement.unevidenced);
  if (acknowledged.size !== requirement.unevidenced.length) errors.push(`${requirement.id}: unevidenced lists an entry twice`);
  const unitKeys = new Set();

  // A surface claimed twice is reported once, under its first owner, so its gaps are not counted twice.
  const surfaces = requirement.surfaces.filter((id) => owner.get(id) === requirement.id).map((id) => {
    const surface = surfaceById.get(id);
    const units = evidenceUnits(surface, evidence);
    const tests = new Set();
    const journeys = new Set();
    for (const unit of units) {
      unitKeys.add(unit.key);
      for (const file of unit.found.test) tests.add(file);
      for (const file of unit.found.journey) journeys.add(file);
      if (!unit.proven && !acknowledged.has(unit.key)) {
        errors.push(`${requirement.id}: ${unit.key} (${surface.location}) has no evidence; it needs ${unit.need}`);
      }
      if (unit.proven && acknowledged.has(unit.key)) {
        errors.push(`${requirement.id}: ${unit.key} now has evidence; remove it from unevidenced`);
      }
    }
    const record = { id, kind: surface.kind, location: surface.location };
    if (surface.kind === 'api') {
      record.endpoints = units.map((unit) => ({ endpoint: unit.key, evidenced: unit.proven }));
    }
    record.gaps = units.filter((unit) => !unit.proven).map((unit) => unit.key);
    record.tests = sorted(tests);
    record.journeys = sorted(journeys);
    return record;
  });

  for (const key of acknowledged) {
    if (!unitKeys.has(key)) errors.push(`${requirement.id}: unevidenced names ${key}, which is not one of its endpoints, pages or modules`);
  }
  const tests = sorted(new Set(surfaces.flatMap((s) => s.tests)));
  const journeys = sorted(new Set(surfaces.flatMap((s) => s.journeys)));
  if (tests.length + journeys.length + evals.length === 0) {
    errors.push(`${requirement.id}: requirement has no evidence at all; no test, journey or eval exercises any of its surfaces`);
  }
  const endpoints = surfaces.flatMap((s) => s.endpoints ?? []);
  const gaps = surfaces.flatMap((s) => s.gaps);
  return {
    id: requirement.id,
    statement: requirement.statement,
    status: gaps.length === 0 ? 'evidenced' : 'partial',
    counts: {
      surfaces: surfaces.length,
      endpoints: endpoints.length,
      endpointsEvidenced: endpoints.filter((e) => e.evidenced).length,
      tests: tests.length,
      journeys: journeys.length,
      evals: evals.length,
      gaps: gaps.length,
    },
    gaps,
    surfaces,
    tests,
    journeys,
    evals,
  };
}

function buildLedger() {
  const errors = [];
  const surfaces = [...apiSurfaces(), ...pageSurfaces(), ...moduleSurfaces()];
  const surfaceById = new Map(surfaces.map((surface) => [surface.id, surface]));
  const tests = collectTests();
  const evidence = deriveEvidence(surfaces, tests);
  const requirements = loadRequirements(errors);

  const owner = new Map();
  for (const requirement of requirements) {
    for (const surfaceId of requirement.surfaces) {
      if (!surfaceById.has(surfaceId)) errors.push(`${requirement.id}: names ${surfaceId}, which the code no longer exposes`);
      else if (owner.has(surfaceId)) errors.push(`${surfaceId}: claimed by both ${owner.get(surfaceId)} and ${requirement.id}`);
      else owner.set(surfaceId, requirement.id);
    }
  }
  for (const surface of surfaces) {
    if (!owner.has(surface.id)) errors.push(`${surface.id} (${surface.location}): feature has no requirement in ${requirementsPath}`);
  }

  const ledgerRequirements = requirements.map((requirement) => ledgerRequirement(requirement, surfaceById, owner, evidence, errors));
  const sum = (field) => ledgerRequirements.reduce((total, r) => total + r.counts[field], 0);
  const ledger = {
    sourceOfTruth: `Generated by scripts/requirements-ledger.mjs from ${requirementsPath} and the code; do not edit`,
    totals: {
      requirements: ledgerRequirements.length,
      evidenced: ledgerRequirements.filter((r) => r.status === 'evidenced').length,
      partial: ledgerRequirements.filter((r) => r.status === 'partial').length,
      surfaces: surfaces.length,
      endpoints: sum('endpoints'),
      endpointsEvidenced: sum('endpointsEvidenced'),
      pages: surfaces.filter((s) => s.kind === 'page').length,
      pagesEvidenced: ledgerRequirements.flatMap((r) => r.surfaces).filter((s) => s.kind === 'page' && s.gaps.length === 0).length,
      gaps: sum('gaps'),
      testFiles: tests.filter((t) => t.kind === 'test').length,
      journeyFiles: tests.filter((t) => t.kind === 'journey').length,
      evalReports: new Set(ledgerRequirements.flatMap((r) => r.evals)).size,
    },
    requirements: ledgerRequirements,
  };
  return { ledger, errors };
}

function renderMarkdown(ledger) {
  const { totals } = ledger;
  const code = (value) => `\`${value}\``;
  const lines = [
    '# Requirements ledger',
    '',
    `Generated by \`pnpm ledger:generate\` from \`${requirementsPath}\` and the code. Do not edit by hand.`,
    '`pnpm ledger:check` fails when a route file, page, agent group, scheduler module, the CLI or the SDK',
    'has no requirement; when an endpoint, page or module has no evidence and is not listed as a known gap;',
    'when a listed gap has gained evidence; when a requirement has no evidence at all; or when this file',
    'is out of date.',
    '',
    'Evidence is derived from the tests, not declared: an endpoint is exercised when a test or Playwright',
    'journey sends a request with its method to a URL matching its path; a page when a journey navigates',
    'to its URL or waits for it; a module when a test imports it. Eval reports are cited per requirement',
    'and must exist.',
    '',
    `- Requirements: ${totals.requirements} (${totals.evidenced} fully evidenced, ${totals.partial} with known gaps)`,
    `- Endpoints exercised: ${totals.endpointsEvidenced} of ${totals.endpoints}`,
    `- Pages with a journey: ${totals.pagesEvidenced} of ${totals.pages}`,
    `- Known gaps: ${totals.gaps}`,
    `- Test files: ${totals.testFiles}; journey files: ${totals.journeyFiles}; eval reports cited: ${totals.evalReports}`,
    '',
    '| Requirement | Status | Endpoints | Tests | Journeys | Evals | Gaps |',
    '|---|---|---|---|---|---|---|',
    ...ledger.requirements.map((r) => {
      const endpoints = r.counts.endpoints === 0 ? '-' : `${r.counts.endpointsEvidenced}/${r.counts.endpoints}`;
      return `| [${r.id}](#${r.id.toLowerCase()}) | ${r.status} | ${endpoints} | ${r.counts.tests} | ${r.counts.journeys} | ${r.counts.evals} | ${r.counts.gaps} |`;
    }),
    '',
  ];
  for (const r of ledger.requirements) {
    lines.push(`## ${r.id}`, '', r.statement, '', `Status: **${r.status}**`, '');
    for (const surface of r.surfaces) {
      lines.push(`- ${code(surface.id)} in ${code(surface.location)}: ${surface.tests.length} tests, ${surface.journeys.length} journeys`);
      for (const gap of surface.gaps) lines.push(`  - no evidence: ${code(gap)}`);
    }
    lines.push('');
    if (r.tests.length > 0) lines.push(`Tests: ${r.tests.map(code).join(', ')}`, '');
    if (r.journeys.length > 0) lines.push(`Journeys: ${r.journeys.map(code).join(', ')}`, '');
    if (r.evals.length > 0) lines.push(`Evals: ${r.evals.map(code).join(', ')}`, '');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function outputs(ledger) {
  return [
    [ledgerJsonPath, `${JSON.stringify(ledger, null, 2)}\n`],
    [ledgerMarkdownPath, renderMarkdown(ledger)],
  ];
}

const mode = process.argv[2];
if (mode !== 'generate' && mode !== 'check') {
  console.error('Usage: requirements-ledger.mjs generate|check');
  process.exit(2);
}

const { ledger, errors } = buildLedger();

if (mode === 'generate') {
  for (const [path, content] of outputs(ledger)) {
    mkdirSync(dirname(join(repositoryRoot, path)), { recursive: true });
    writeFileSync(join(repositoryRoot, path), content);
    console.log(`Wrote ${path}`);
  }
} else {
  for (const [path, content] of outputs(ledger)) {
    const current = existsSync(join(repositoryRoot, path)) ? read(path) : null;
    if (current !== content) errors.push(`${path} is out of date; run pnpm ledger:generate and commit the result`);
  }
}

const { totals } = ledger;
const summary =`${totals.requirements} requirements, ${totals.evidenced} fully evidenced, ${totals.gaps} known gaps; ${totals.endpointsEvidenced}/${totals.endpoints} endpoints and ${totals.pagesEvidenced}/${totals.pages} pages evidenced`;
if (errors.length > 0) {
  console.error(`Requirements ledger: ${errors.length} problem(s) (${summary}):`);
  for (const error of errors) console.error(`- ${error}`);
  // generate still writes the ledger so the gaps are visible; check is the gate.
  if (mode === 'check') process.exitCode = 1;
} else {
  console.log(`Requirements ledger: ${summary}.`);
}
