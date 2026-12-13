// Shared harness for the load, soak and fault runs (`pnpm -s load|soak|fault`).
//
// It boots the real server from source on a throwaway SQLite database, with an
// environment built from scratch: no inherited variable (so no model key) and
// a working directory outside the repository (so the server's `.env` loader
// finds nothing). Every model base URL points at a local tripwire that counts
// requests; a run passes only if the tripwire saw none, which proves no model
// was called. Results are written as JSON next to a Markdown report that is
// rendered from them, so every number in the report comes from a run.

import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cpus, totalmem, tmpdir, release, platform, arch } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { randomBytes } from 'node:crypto';

export const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_ENTRY = join(REPOSITORY_ROOT, 'packages/server/src/index.ts');
const PROBE_ENTRY = join(REPOSITORY_ROOT, 'scripts/load-probe.mjs');
const RESULTS_DIRECTORY = join(REPOSITORY_ROOT, 'docs/operations/load-soak-fault');
const REPORT_PATH = join(REPOSITORY_ROOT, 'docs/operations/load-soak-fault.md');
const requireFromServer = createRequire(join(REPOSITORY_ROOT, 'packages/server/package.json'));

/** better-sqlite3 from the server package, for read-only inspection and lock injection. */
export const Database = requireFromServer('better-sqlite3');

const READY_TIMEOUT_MS = 60_000;
const READY_POLL_MS = 200;
/** Claude Haiku is priced, so a manifest on it passes the spend gate and reaches the node. */
export const MODEL = { provider: 'anthropic', modelId: 'claude-haiku-5-5' };

/** Reads a positive integer from the environment, or `fallback` when unset. */
export function positiveIntegerEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 1 || String(value) !== raw.trim()) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}

export function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

/** Nearest-rank percentile of `values` (0 when empty). */
export function percentile(values, fraction) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))];
}

export function round(value, digits = 2) {
  return Number(value.toFixed(digits));
}

/**
 * Largest of `values` (0 when empty). A loop, not `Math.max(...values)`, which
 * overflows the call stack on the hundreds of thousands of samples a long run
 * records.
 */
export function maximum(values) {
  let largest = values.length === 0 ? 0 : -Infinity;
  for (const value of values) if (value > largest) largest = value;
  return largest;
}

/** Smallest of `values` (0 when empty); see {@link maximum}. */
function minimum(values) {
  return -maximum(values.map((value) => -value));
}

/** Latency summary in milliseconds. */
export function latencySummary(durations) {
  return {
    count: durations.length,
    p50: round(percentile(durations, 0.5)),
    p95: round(percentile(durations, 0.95)),
    p99: round(percentile(durations, 0.99)),
    max: round(maximum(durations)),
  };
}

/** A TCP port that was free a moment ago. */
export async function freePort() {
  const server = createServer();
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  await new Promise((resolveClose) => server.close(resolveClose));
  return port;
}

/**
 * Local HTTP endpoint every model base URL points at. Any request is a model
 * call the run should never have made; it is counted and refused.
 */
export async function startModelTripwire() {
  const hits = [];
  const server = createServer((request, response) => {
    hits.push({ method: request.method, url: request.url });
    request.resume();
    response.writeHead(401, { 'content-type': 'application/json' });
    response.end('{"type":"error","error":{"type":"authentication_error","message":"load-harness tripwire"}}');
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    hits: () => hits.length,
    close: () => new Promise((resolveClose) => server.close(resolveClose)),
  };
}

/** Per-run secrets. Fresh each run, so a leaked value is attributable to this run. */
export function runSecrets() {
  return {
    jwtSecret: `load-harness-jwt-${randomBytes(24).toString('hex')}`,
    scimToken: `load-harness-scim-${randomBytes(24).toString('hex')}`,
    vaultMasterKey: randomBytes(32).toString('hex'),
  };
}

/**
 * A server process booted from source with a scrubbed environment.
 * `mode` is `production` (the default: auth, strict config) or `development`
 * (needed only for the in-system chaos injector, which production refuses).
 */
export class ServerProcess {
  /** Every server spawned by this process, so a failed run can still kill them all. */
  static spawned = new Set();

  /** Kills every server still running; for a run's final cleanup. */
  static async killAll() {
    await Promise.all([...ServerProcess.spawned].filter((server) => server.alive()).map((server) => server.stop('SIGKILL')));
  }

  constructor(options) {
    this.options = options;
    this.port = options.port;
    this.baseUrl = `http://127.0.0.1:${options.port}`;
    this.logPath = join(options.workDirectory, `server-${options.label ?? 'main'}-${Date.now()}.log`);
    this.probePath = options.probeIntervalMs ? join(options.workDirectory, `probe-${options.label ?? 'main'}-${Date.now()}.jsonl`) : undefined;
    this.child = undefined;
    this.exit = undefined;
  }

  static async start(options) {
    const server = new ServerProcess(options);
    await server.spawn();
    return server;
  }

  environment() {
    const { mode = 'production', databasePath, casPath, secrets, tripwireUrl, rateLimitMax, extraEnv = {} } = this.options;
    const env = {
      PATH: process.env['PATH'] ?? '/usr/bin:/bin',
      HOME: this.options.workDirectory,
      TMPDIR: this.options.workDirectory,
      PROMPTSHEON_NODE_ENV: mode,
      PROMPTSHEON_HOST: '127.0.0.1',
      PROMPTSHEON_PORT: String(this.port),
      PROMPTSHEON_DB_PATH: databasePath,
      PROMPTSHEON_CAS_PATH: casPath,
      PROMPTSHEON_AUTH: 'true',
      PROMPTSHEON_JWT_SECRET: secrets.jwtSecret,
      PROMPTSHEON_SCIM_TOKEN: secrets.scimToken,
      PROMPTSHEON_VAULT_MASTER_KEY: secrets.vaultMasterKey,
      // Production refuses to boot without an organization bound to the SCIM
      // token; none exists before onboarding, so this one never matches.
      PROMPTSHEON_SCIM_ORG_ID: 'load-harness-unbound-org',
      PROMPTSHEON_CORS_ORIGIN: 'http://localhost:3000',
      PROMPTSHEON_LOG_LEVEL: 'info',
      PROMPTSHEON_LLM_PROVIDER: MODEL.provider,
      PROMPTSHEON_LLM_MODEL: MODEL.modelId,
      PROMPTSHEON_LLM_MAX_RETRIES: '0',
      ANTHROPIC_BASE_URL: tripwireUrl,
      OPENAI_BASE_URL: tripwireUrl,
      // The custom provider's own base, so no provider can reach a real model.
      LLM_BASE_URL: tripwireUrl,
      ...(rateLimitMax === undefined ? {} : { PROMPTSHEON_RATE_LIMIT_MAX: String(rateLimitMax) }),
      ...extraEnv,
    };
    if (this.probePath) {
      env['LOAD_PROBE_FILE'] = this.probePath;
      env['LOAD_PROBE_INTERVAL_MS'] = String(this.options.probeIntervalMs);
    }
    return env;
  }

  async spawn() {
    const tsxLoader = pathToFileURL(join(dirname(requireFromServer.resolve('tsx/package.json')), 'dist/loader.mjs')).href;
    const log = openSync(this.logPath, 'a');
    this.child = spawn(process.execPath, [
      '--expose-gc',
      '--import', tsxLoader,
      '--import', pathToFileURL(PROBE_ENTRY).href,
      SERVER_ENTRY,
    ], { cwd: this.options.workDirectory, env: this.environment(), stdio: ['ignore', log, log] });
    closeSync(log);
    ServerProcess.spawned.add(this);
    this.exited = new Promise((resolveExit) => {
      this.child.once('exit', (code, signal) => {
        this.exit = { code, signal, at: performance.now() };
        resolveExit(this.exit);
      });
    });
    await this.waitReady();
  }

  get pid() {
    return this.child.pid;
  }

  alive() {
    return this.exit === undefined;
  }

  async waitReady(timeoutMs = READY_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!this.alive()) throw new Error(`server exited before it was ready (${JSON.stringify(this.exit)}); log: ${this.logPath}`);
      try {
        const response = await fetch(`${this.baseUrl}/api/ready`);
        if (response.ok) return;
      } catch {
        // Not listening yet.
      }
      await sleep(READY_POLL_MS);
    }
    throw new Error(`server was not ready within ${timeoutMs} ms; log: ${this.logPath}`);
  }

  /** Resident set size in bytes, read by the OS. */
  rssBytes() {
    try {
      return Number.parseInt(execFileSync('ps', ['-o', 'rss=', '-p', String(this.pid)], { encoding: 'utf8' }).trim(), 10) * 1024;
    } catch {
      return 0;
    }
  }

  /** Probe samples so far. */
  probeSamples() {
    if (!this.probePath || !existsSync(this.probePath)) return [];
    return readFileSync(this.probePath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  }

  /** Forces a GC in the server and waits for the probe sample it triggers. */
  async sampleAfterGc() {
    const before = this.probeSamples().length;
    this.child.kill('SIGUSR2');
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const samples = this.probeSamples();
      if (samples.length > before) return samples[samples.length - 1];
      await sleep(50);
    }
    throw new Error('the probe did not answer a sample request');
  }

  log() {
    return existsSync(this.logPath) ? readFileSync(this.logPath, 'utf8') : '';
  }

  /** Sends `signal` and resolves with how the process ended and how long it took. */
  async stop(signal = 'SIGTERM', timeoutMs = 60_000) {
    if (!this.alive()) return { code: this.exit.code, signal: this.exit.signal, elapsedMs: 0, timedOut: false, graceful: false };
    const started = performance.now();
    this.child.kill(signal);
    const timer = sleep(timeoutMs).then(() => 'timeout');
    const outcome = await Promise.race([this.exited, timer]);
    if (outcome === 'timeout') {
      this.child.kill('SIGKILL');
      await this.exited;
      return { code: null, signal: 'SIGKILL', elapsedMs: round(performance.now() - started), timedOut: true, graceful: false };
    }
    // `server.stopped` is logged only at the end of the graceful shutdown, so its
    // absence means something ended the process before the shutdown finished.
    const graceful = outcome.code === 0 && this.log().includes('"event":"server.stopped"');
    return { code: outcome.code, signal: outcome.signal, elapsedMs: round(outcome.at - started), timedOut: false, graceful };
  }
}

/** A scratch directory for one run, removed by `cleanup`. */
export function workDirectory(prefix) {
  return mkdtempSync(join(tmpdir(), `promptsheon-${prefix}-`));
}

/** Removes a run's scratch directory, unless LOAD_KEEP_WORKDIR=1 keeps it (and its server logs) for investigation. */
export function removeDirectory(path) {
  if (process.env['LOAD_KEEP_WORKDIR'] === '1') {
    console.error(`kept ${path}`);
    return;
  }
  rmSync(path, { recursive: true, force: true });
}

/** Size in bytes of the database file and its WAL. */
export function databaseFileSizes(databasePath) {
  const size = (path) => (existsSync(path) ? statSync(path).size : 0);
  return { db: size(databasePath), wal: size(`${databasePath}-wal`) };
}

// ---------------------------------------------------------------------------
// Leakage

// Every repetition is bounded: an unbounded one rescans the rest of the text from
// each position, which takes minutes on a large response body.
const LEAK_PATTERNS = [
  ['stack trace', /\bat\s+(?:async\s+)?[\w$.<>[\]]{0,200}\s*\(?(?:file:\/\/|\/|node:)[^)\s]{0,400}:\d+:\d+/],
  ['source location', /[\w./-]{1,400}\.(?:ts|js|mjs|cjs):\d+/],
  ['absolute path', /(?:^|["'\s(=])\/(?:Users|home|private|tmp|var|opt|root|etc|srv|app|data)\/[\w.-]/],
  ['windows path', /\b[A-Za-z]:\\[\w.-]/],
  ['node_modules', /node_modules/],
  ['SQL statement', /\b(?:SELECT\s+[\s\S]{1,120}?\s+FROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+TABLE|PRAGMA\s+\w+)\b/i],
  ['SQLite error', /SQLITE_[A-Z_]+|SqliteError|no such (?:table|column)|constraint failed|database is locked|disk I\/O error|database or disk is full/i],
  ['API key', /\bpk_[0-9a-f]{16,}/],
  ['Anthropic key', /sk-ant-[\w-]{8,}/],
  ['OpenAI key', /\bsk-(?:proj-)?[A-Za-z0-9]{20,}/],
  ['bearer credential', /Bearer\s+[\w.-]{12,}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];

/**
 * Names of everything in `text` that must never reach a client: stack traces,
 * file paths, SQL and SQLite internals, and credentials (patterns plus the
 * run's own literal secrets).
 */
export function findLeaks(text, literals = [], { allowCredential } = {}) {
  const found = [];
  for (const [name, pattern] of LEAK_PATTERNS) {
    if (allowCredential && name === 'API key') continue;
    if (pattern.test(text)) found.push(name);
  }
  for (const literal of literals) {
    if (literal && text.includes(literal)) found.push('run secret');
  }
  return found;
}

/** Whether `body` is the API's error envelope `{ error: { code, message } }`. */
export function isErrorEnvelope(body) {
  return typeof body === 'object' && body !== null && typeof body.error === 'object' && body.error !== null
    && typeof body.error.code === 'string' && body.error.code.length > 0
    && typeof body.error.message === 'string' && body.error.message.length > 0;
}

/** Probe paths that answer with their own `{ status, db }` shape rather than the error envelope. */
const PROBE_PATHS = new Set(['/api/health', '/api/ready']);

/**
 * HTTP client that times every request and audits every response: no body may
 * leak internals or secrets, and every API error must use the envelope.
 */
export class AuditedClient {
  constructor(baseUrl, { apiKey, secrets = [] } = {}) {
    this.baseUrl = baseUrl;
    this.apiKey = apiKey;
    this.secrets = secrets.filter(Boolean);
    this.violations = [];
    this.audited = 0;
  }

  async request(method, path, { body, rawBody, headers = {}, auth = true, signal, allowCredential = false, label } = {}) {
    const requestHeaders = { ...headers };
    if (auth && this.apiKey) requestHeaders['authorization'] = `Bearer ${this.apiKey}`;
    let payload;
    if (rawBody !== undefined) payload = rawBody;
    else if (body !== undefined) {
      payload = JSON.stringify(body);
      requestHeaders['content-type'] ??= 'application/json';
    }
    const started = performance.now();
    let response;
    let text;
    try {
      response = await fetch(`${this.baseUrl}${path}`, { method, headers: requestHeaders, body: payload, signal });
      text = await response.text();
    } catch (error) {
      return { status: 0, ms: performance.now() - started, error: error?.cause?.code ?? error?.name ?? 'network error', text: '', json: undefined, headers: new Headers() };
    }
    const ms = performance.now() - started;
    let json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    this.audit({ method, path, status: response.status, text, json, allowCredential, label });
    return { status: response.status, ms, text, json, headers: response.headers };
  }

  audit({ method, path, status, text, json, allowCredential, label }) {
    this.audited += 1;
    const where = label ?? `${method} ${path.split('?')[0]}`;
    const leaks = findLeaks(text, this.secrets, { allowCredential });
    if (leaks.length > 0) this.violations.push({ where, status, kind: 'leak', detail: leaks.join(', ') });
    const bare = path.split('?')[0];
    if (status >= 400 && bare.startsWith('/api/') && !PROBE_PATHS.has(bare) && !isErrorEnvelope(json)) {
      this.violations.push({ where, status, kind: 'envelope', detail: 'error body is not { error: { code, message } }' });
    }
  }
}

/** Secrets a log line must never carry. */
export function logLeaks(logText, literals) {
  return literals.filter((literal) => literal && logText.includes(literal)).length;
}

// ---------------------------------------------------------------------------
// Tenant and fixtures

/** Onboards the first admin and returns its API key and organization. */
export async function bootstrapTenant(baseUrl, secrets) {
  const client = new AuditedClient(baseUrl, { secrets });
  const response = await client.request('POST', '/api/bootstrap/admin', {
    auth: false,
    allowCredential: true,
    body: { adminName: 'Load Harness', adminEmail: 'load-harness@example.com', orgName: 'Load Harness Org' },
  });
  if (response.status !== 201 || typeof response.json?.apiKey !== 'string') {
    throw new Error(`bootstrap failed with ${response.status}`);
  }
  return { apiKey: response.json.apiKey, organizationId: response.json.org.id, userId: response.json.user.id, violations: client.violations };
}

/** A leaf manifest on {@link MODEL} with one DAG node, `nodeId`. */
export function manifestWithNode(capabilityId, nodeId, { totalTimeoutMs = 60_000 } = {}) {
  const leaf = (id) => ({
    id,
    version: 1,
    prompt: { systemPrompt: 'Answer briefly.', userTemplate: '{{input}}' },
    model: { provider: MODEL.provider, modelId: MODEL.modelId, temperature: 0, maxTokens: 64 },
    // The schema caps a call at 10 minutes and a node at 5.
    runtime: { timeoutMs: Math.min(totalTimeoutMs, 600_000), nodeTimeoutMs: Math.min(totalTimeoutMs, 300_000), totalTimeoutMs, maxRetries: 0, canaryPercent: 0, concurrencyLimit: 1 },
    context: { inputsSchema: {}, outputsSchema: {}, requiredContextVars: [] },
    memory: { enabled: false, type: 'stateless' },
    guardrails: { pre: [], post: [] },
    tools: [],
    mcpServers: [],
    evaluation: { datasets: [], scorers: [], passThreshold: 0.5 },
    nodes: [],
    edges: [],
    metadata: { capabilityId, createdBy: 'load-harness', goal: 'load harness fixture' },
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  });
  return {
    ...leaf('load-harness-manifest'),
    nodes: [{
      id: nodeId,
      name: nodeId,
      description: '',
      goal: 'answer',
      manifest: leaf(`${nodeId}-manifest`),
      dependsOn: [],
      preGuardrails: [],
      postGuardrails: [],
      observability: { logInputs: false, logOutputs: false, trackLatency: true, trackCost: true },
      hooks: {},
      retry: { kind: 'constant', maxAttempts: 1, baseDelayMs: 100, maxDelayMs: 1000 },
      conversationManager: { kind: 'sliding-window' },
      state: { enabled: false, type: 'stateless' },
      limits: {},
    }],
  };
}

/** The agent specification durable jobs run in the load mix. */
export function agentSpecification() {
  return {
    specification: {
      role: 'load harness agent',
      objective: 'Answer the question in one sentence.',
      prompt: { system: 'Answer briefly and accurately.' },
      modelPolicy: { provider: MODEL.provider, model: MODEL.modelId },
      lifecycle: { owner: 'load-harness' },
    },
    changeReason: 'load harness fixture',
  };
}

/** Creates the workspace → project → capability → dataset chain, a manifest and an agent specification. */
export async function seedFixtures(client, { cases = 20 } = {}) {
  const expectCreated = (response, what) => {
    if (response.status !== 201) throw new Error(`could not create ${what}: ${response.status} ${response.text.slice(0, 200)}`);
    return response.json;
  };
  const workspace = expectCreated(await client.request('POST', '/api/workspaces', { body: { name: 'Load workspace' } }), 'workspace');
  const project = expectCreated(await client.request('POST', '/api/projects', { body: { workspaceId: workspace.id, name: 'Load project' } }), 'project');
  const capability = expectCreated(await client.request('POST', '/api/capabilities', { body: { projectId: project.id, name: 'Load capability' } }), 'capability');
  const dataset = expectCreated(await client.request('POST', '/api/datasets', { body: { capabilityId: capability.id, name: 'Load dataset' } }), 'dataset');
  for (let index = 0; index < cases; index += 1) {
    expectCreated(await client.request('POST', `/api/datasets/${dataset.id}/cases`, { body: { inputs: `question ${index}`, expected: `answer ${index}` } }), 'case');
  }
  const manifest = expectCreated(await client.request('POST', '/api/manifests', { body: manifestWithNode(capability.id, 'answer') }), 'manifest');
  const specification = expectCreated(await client.request('POST', `/api/workspaces/${workspace.id}/agent-specifications`, { body: agentSpecification() }), 'agent specification');
  return {
    workspaceId: workspace.id,
    projectId: project.id,
    capabilityId: capability.id,
    datasetId: dataset.id,
    caseCount: cases,
    manifestHash: manifest.hash,
    agentHash: specification.hash,
  };
}

// ---------------------------------------------------------------------------
// Load generation

/**
 * Runs `task(index)` on `concurrency` workers until `total` tasks ran or
 * `durationMs` elapsed, whichever is set (both: whichever first).
 */
export async function runPool({ concurrency, total = Number.POSITIVE_INFINITY, durationMs = Number.POSITIVE_INFINITY, task }) {
  let next = 0;
  const deadline = performance.now() + durationMs;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < total && performance.now() < deadline) {
      const index = next;
      next += 1;
      await task(index);
    }
  }));
  return next;
}

/** Picks an operation by weight; `random` is injectable for a fixed mix. */
export function weightedPicker(operations, random) {
  const totalWeight = operations.reduce((sum, operation) => sum + operation.weight, 0);
  return () => {
    let roll = random() * totalWeight;
    for (const operation of operations) {
      roll -= operation.weight;
      if (roll < 0) return operation;
    }
    return operations[operations.length - 1];
  };
}

/** Small deterministic PRNG (mulberry32), so every run issues the same request mix. */
export function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Records latencies and statuses per operation. */
export class LoadRecorder {
  constructor() {
    this.byOperation = new Map();
    this.started = performance.now();
  }

  record(name, kind, response) {
    let entry = this.byOperation.get(name);
    if (!entry) {
      entry = { kind, durations: [], statuses: {}, networkErrors: 0 };
      this.byOperation.set(name, entry);
    }
    if (response.status === 0) entry.networkErrors += 1;
    else entry.durations.push(response.ms);
    entry.statuses[response.status] = (entry.statuses[response.status] ?? 0) + 1;
  }

  summary() {
    const elapsedMs = performance.now() - this.started;
    const operations = {};
    const all = { read: [], write: [] };
    let requests = 0;
    let serverErrors = 0;
    let unexpected = 0;
    let networkErrors = 0;
    for (const [name, entry] of [...this.byOperation.entries()].sort(([left], [right]) => left.localeCompare(right))) {
      const count = Object.values(entry.statuses).reduce((sum, value) => sum + value, 0);
      const fiveHundreds = Object.entries(entry.statuses).filter(([status]) => Number(status) >= 500).reduce((sum, [, value]) => sum + value, 0);
      const nonSuccess = Object.entries(entry.statuses).filter(([status]) => Number(status) < 200 || Number(status) >= 300).reduce((sum, [, value]) => sum + value, 0);
      operations[name] = { kind: entry.kind, requests: count, statuses: entry.statuses, latencyMs: latencySummary(entry.durations) };
      all[entry.kind].push(...entry.durations);
      requests += count;
      serverErrors += fiveHundreds;
      unexpected += nonSuccess;
      networkErrors += entry.networkErrors;
    }
    return {
      elapsedMs: round(elapsedMs),
      requests,
      throughputPerSecond: round(requests / (elapsedMs / 1_000)),
      errorRate: requests ? round(unexpected / requests, 5) : 0,
      serverErrors,
      networkErrors,
      latencyMs: latencySummary([...all.read, ...all.write]),
      readLatencyMs: latencySummary(all.read),
      writeLatencyMs: latencySummary(all.write),
      operations,
    };
  }
}

/**
 * The request mix: weighted reads and writes across the product's main
 * surfaces. Reads dominate, as in UI traffic. `writeWeights` sets how often
 * cases, datasets and durable jobs are created; admitted jobs are pushed onto
 * `admitted` for {@link settleQueue}.
 *
 * Without `casesPerDataset` every case goes to the seeded dataset, so its case
 * list grows for the whole run. With it, once the dataset in use holds that
 * many cases a new one is created (a request audited but not recorded) and
 * case reads and writes move to it, which keeps the data each request touches
 * the same size from the start of a run to its end.
 */
export function buildRequestMix(client, fixtures, admitted, writeWeights = { cases: 6, datasets: 1, jobs: 3 }, { casesPerDataset } = {}) {
  const { workspaceId, manifestHash, agentHash, capabilityId } = fixtures;
  let sequence = 0;
  let datasetId = fixtures.datasetId;
  let casesInDataset = fixtures.caseCount ?? 0;
  const startNextDataset = async () => {
    const created = await client.request('POST', '/api/datasets', { body: { capabilityId, name: `rotation ${sequence}` }, label: 'POST /api/datasets (rotation)' });
    if (created.status !== 201) throw new Error(`could not create the next dataset: HTTP ${created.status}`);
    datasetId = created.json.id;
    casesInDataset = 0;
  };
  const read = (name, weight, path) => ({ name, kind: 'read', weight, run: () => client.request('GET', typeof path === 'function' ? path() : path, { label: name }) });
  return [
    read('GET /api/health', 4, '/api/health'),
    read('GET /api/ready', 2, '/api/ready'),
    read('GET /api/workspaces', 6, '/api/workspaces'),
    read('GET /api/workspaces/:id', 5, `/api/workspaces/${workspaceId}`),
    read('GET /api/capabilities', 4, '/api/capabilities'),
    read('GET /api/datasets', 6, `/api/datasets?capabilityId=${capabilityId}`),
    read('GET /api/datasets/:id', 5, () => `/api/datasets/${datasetId}`),
    read('GET /api/datasets/:id/cases', 6, () => `/api/datasets/${datasetId}/cases`),
    read('GET /api/manifests/:hash', 4, `/api/manifests/${manifestHash}`),
    read('GET agent-specifications', 3, `/api/workspaces/${workspaceId}/agent-specifications`),
    read('GET /api/executions', 3, '/api/executions'),
    read('GET /api/execution-jobs/metrics', 3, '/api/execution-jobs/metrics'),
    read('GET /api/autonomy', 5, '/api/autonomy'),
    read('GET /api/decisions', 5, '/api/decisions'),
    read('GET /api/inbox', 3, '/api/inbox'),
    {
      name: 'POST /api/datasets/:id/cases', kind: 'write', weight: writeWeights.cases,
      run: async () => {
        sequence += 1;
        if (casesPerDataset !== undefined && casesInDataset >= casesPerDataset) await startNextDataset();
        casesInDataset += 1;
        return client.request('POST', `/api/datasets/${datasetId}/cases`, { body: { inputs: `question ${sequence}`, expected: `answer ${sequence}` }, label: 'POST /api/datasets/:id/cases' });
      },
    },
    {
      name: 'POST /api/datasets', kind: 'write', weight: writeWeights.datasets,
      run: () => { sequence += 1; return client.request('POST', '/api/datasets', { body: { capabilityId, name: `dataset ${sequence}` }, label: 'POST /api/datasets' }); },
    },
    {
      name: 'POST execution-jobs', kind: 'write', weight: writeWeights.jobs,
      run: async () => {
        sequence += 1;
        const idempotencyKey = `mix-${sequence}`;
        const response = await client.request('POST', `/api/workspaces/${workspaceId}/execution-jobs`, { body: { agentHash, inputs: { question: `question ${sequence}` }, idempotencyKey }, label: 'POST execution-jobs' });
        if (response.status === 202) admitted.push({ id: response.json.id, idempotencyKey });
        return response;
      },
    },
  ];
}

/** Waits for every admitted job to reach a terminal state, then reads their history. */
export async function settleQueue(databasePath, admitted, timeoutMs = 120_000) {
  const db = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    const terminal = "('completed','failed','cancelled','timed-out','partially-completed')";
    const deadline = Date.now() + timeoutMs;
    const pendingCount = () => db.prepare(`SELECT COUNT(*) AS count FROM execution_jobs WHERE state NOT IN ${terminal}`).get().count;
    while (pendingCount() > 0 && Date.now() < deadline) await sleep(250);
    const rows = db.prepare(`SELECT id, idempotency_key AS idempotencyKey, state, attempts, error, created_at AS createdAt, completed_at AS completedAt FROM execution_jobs`).all();
    const byId = new Map(rows.map((row) => [row.id, row]));
    const settled = admitted.filter(({ id }) => {
      const row = byId.get(id);
      return row && ['completed', 'failed', 'cancelled', 'timed-out', 'partially-completed'].includes(row.state);
    });
    const keys = new Map();
    for (const row of rows) keys.set(row.idempotencyKey, (keys.get(row.idempotencyKey) ?? 0) + 1);
    const settleDurations = settled.map(({ id }) => {
      const row = byId.get(id);
      return Date.parse(row.completedAt) - Date.parse(row.createdAt);
    }).filter((value) => Number.isFinite(value));
    // Attempt rows carry the real start of each run: a claim handed back to the queue deletes its row.
    const attempts = db.prepare('SELECT job_id AS jobId, started_at AS startedAt, ended_at AS endedAt FROM execution_attempts').all();
    const firstStart = new Map();
    const runDurations = [];
    for (const attempt of attempts) {
      const started = Date.parse(attempt.startedAt);
      if (!firstStart.has(attempt.jobId) || started < firstStart.get(attempt.jobId)) firstStart.set(attempt.jobId, started);
      if (attempt.endedAt) runDurations.push(Date.parse(attempt.endedAt) - started);
    }
    const queueWaits = settled.map(({ id }) => firstStart.get(id) - Date.parse(byId.get(id).createdAt)).filter((value) => Number.isFinite(value));
    const settledTimes = settled.map(({ id }) => byId.get(id)).map((row) => [Date.parse(row.createdAt), Date.parse(row.completedAt)]);
    const drainWindowMs = settledTimes.length ? maximum(settledTimes.map(([, done]) => done)) - minimum(settledTimes.map(([created]) => created)) : 0;
    const states = {};
    const errors = {};
    for (const row of rows) {
      states[row.state] = (states[row.state] ?? 0) + 1;
      if (row.error) errors[row.error.slice(0, 120)] = (errors[row.error.slice(0, 120)] ?? 0) + 1;
    }
    return {
      admitted: admitted.length,
      settled: settled.length,
      pending: pendingCount(),
      states,
      multipleAttempts: rows.filter((row) => row.attempts > 1).length,
      duplicateKeys: [...keys.values()].filter((count) => count > 1).length,
      settleLatencyMs: latencySummary(settleDurations),
      queueWaitMs: latencySummary(queueWaits),
      runMs: latencySummary(runDurations),
      drainPerSecond: drainWindowMs > 0 ? round(settled.length / (drainWindowMs / 1_000)) : 0,
      errors,
      errorLeaks: Object.keys(errors).flatMap((error) => findLeaks(error)),
    };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Environment and results

function git(args) {
  try {
    return execFileSync('git', args, { cwd: REPOSITORY_ROOT, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

/** Where and on what the run happened. */
export function environmentInfo() {
  const processors = cpus();
  let pnpmVersion = 'unknown';
  try {
    pnpmVersion = execFileSync('pnpm', ['--version'], { encoding: 'utf8' }).trim();
  } catch {
    // pnpm is optional for a direct `node scripts/...` run.
  }
  return {
    capturedAt: new Date().toISOString(),
    commit: git(['rev-parse', '--short', 'HEAD']),
    workingTreeClean: git(['status', '--porcelain', '--untracked-files=no']) === '',
    node: process.version,
    pnpm: pnpmVersion,
    os: `${platform()} ${release()} ${arch()}`,
    cpu: `${processors[0]?.model ?? 'unknown'} × ${processors.length}`,
    memoryGb: round(totalmem() / 1024 ** 3, 1),
  };
}

/** One pass/fail line of a report. */
export function check(name, passed, measured, threshold) {
  return { name, passed: Boolean(passed), measured, threshold };
}

/**
 * Stores one run's result and re-renders the report from every stored result.
 * Returns whether every check of this run passed.
 */
export function publishResult(kind, result) {
  mkdirSync(RESULTS_DIRECTORY, { recursive: true });
  writeFileSync(join(RESULTS_DIRECTORY, `${kind}.json`), `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(REPORT_PATH, renderReport());
  return printChecks(kind, result, `report: ${REPORT_PATH}`);
}

/**
 * Where partial runs leave their results: one fixed directory, so each subset
 * run replaces the last one's result instead of leaving another directory.
 */
const UNPUBLISHED_DIRECTORY = join(tmpdir(), 'promptsheon-unpublished');

/**
 * Stores a partial run's result as `<tmpdir>/promptsheon-unpublished/<kind>.json`,
 * replacing the previous partial run's, and prints its checks and that path,
 * leaving the published results and report untouched: a subset run must never
 * replace a full run's evidence. Returns whether every check passed.
 */
export function writeUnpublishedResult(kind, result) {
  removeEarlierUnpublishedResults(kind);
  mkdirSync(UNPUBLISHED_DIRECTORY, { recursive: true });
  const path = join(UNPUBLISHED_DIRECTORY, `${kind}.json`);
  writeFileSync(path, `${JSON.stringify(result, null, 2)}\n`);
  return printChecks(kind, result, `not published; result: ${path}`);
}

/**
 * Removes the one-file directories (`<tmpdir>/promptsheon-<kind>-XXXXXX/<kind>.json`)
 * that partial runs left before they wrote to {@link UNPUBLISHED_DIRECTORY}.
 * Work directories share the prefix but hold a database and logs, so a directory
 * is removed only when the result file is all it holds.
 */
function removeEarlierUnpublishedResults(kind) {
  const prefix = `promptsheon-${kind}-`;
  for (const entry of readdirSync(tmpdir(), { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const directory = join(tmpdir(), entry.name);
    let contents;
    try {
      contents = readdirSync(directory);
    } catch {
      // Another user's directory in a shared /tmp, or one removed since the listing: not ours to clean.
      continue;
    }
    if (contents.length === 1 && contents[0] === `${kind}.json`) {
      rmSync(directory, { recursive: true, force: true });
      console.error(`removed an earlier partial result: ${directory}`);
    }
  }
}

/** Prints one line per check and a summary naming where the result went; returns whether every check passed. */
function printChecks(kind, result, destination) {
  const checks = result.checks ?? result.scenarios.flatMap((scenario) => scenario.checks);
  const failed = checks.filter((item) => !item.passed);
  for (const item of checks) {
    console.log(`${item.passed ? 'PASS' : 'FAIL'}  ${item.name}  measured=${formatValue(item.measured)}  threshold=${item.threshold}`);
  }
  console.log(`\n${kind}: ${checks.length - failed.length}/${checks.length} checks passed; ${destination}`);
  return failed.length === 0;
}

function formatValue(value) {
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

function table(headers, rows) {
  const escape = (cell) => String(cell).replaceAll('|', '\\|').replaceAll('\n', ' ');
  return [
    `| ${headers.join(' | ')} |`,
    `|${headers.map(() => '---').join('|')}|`,
    ...rows.map((row) => `| ${row.map(escape).join(' | ')} |`),
  ].join('\n');
}

function checksTable(checks) {
  return table(['Check', 'Result', 'Measured', 'Threshold'], checks.map((item) => [item.name, item.passed ? 'pass' : '**FAIL**', formatValue(item.measured), item.threshold]));
}

function environmentLine(environment) {
  return `Captured ${environment.capturedAt} at commit \`${environment.commit}\`${environment.workingTreeClean ? '' : ' (with uncommitted changes)'} on ${environment.os}, ${environment.cpu}, ${environment.memoryGb} GB RAM, Node.js ${environment.node}, pnpm ${environment.pnpm}.`;
}

function renderLoad(result) {
  const operations = Object.entries(result.load.operations).map(([name, entry]) => [
    name, entry.kind, entry.requests, Object.entries(entry.statuses).map(([status, count]) => `${status}×${count}`).join(' '),
    entry.latencyMs.p50, entry.latencyMs.p95, entry.latencyMs.p99,
  ]);
  return [
    '## Load',
    '',
    environmentLine(result.environment),
    '',
    `Command: \`${result.command}\`. ${result.description}`,
    '',
    table(['Measure', 'Value'], [
      ['Requests', result.load.requests],
      ['Duration (ms)', result.load.elapsedMs],
      ['Concurrency', result.concurrency],
      ['Throughput (req/s)', result.load.throughputPerSecond],
      ['Non-2xx rate', result.load.errorRate],
      ['5xx responses', result.load.serverErrors],
      ['Read latency p50 / p95 / p99 (ms)', `${result.load.readLatencyMs.p50} / ${result.load.readLatencyMs.p95} / ${result.load.readLatencyMs.p99}`],
      ['Write latency p50 / p95 / p99 (ms)', `${result.load.writeLatencyMs.p50} / ${result.load.writeLatencyMs.p95} / ${result.load.writeLatencyMs.p99}`],
      ['Durable jobs admitted / settled', `${result.queue.admitted} / ${result.queue.settled}`],
      ['Job queue wait p50 / p95 at saturation (ms)', `${result.queue.queueWaitMs.p50} / ${result.queue.queueWaitMs.p95}`],
      ['Job run p50 / p95 (ms)', `${result.queue.runMs.p50} / ${result.queue.runMs.p95}`],
      ['Durable worker drain rate (jobs/s)', result.queue.drainPerSecond],
      ['Job outcomes', Object.entries(result.queue.states).map(([state, count]) => `${state}×${count}`).join(' ')],
      ['Rate-limit probe', `${result.rateLimit.allowed} allowed, ${result.rateLimit.limited} answered 429, ${result.rateLimit.serverErrors} 5xx`],
    ]),
    '',
    '### Per operation',
    '',
    table(['Operation', 'Kind', 'Requests', 'Statuses', 'p50 ms', 'p95 ms', 'p99 ms'], operations),
    '',
    '### Thresholds',
    '',
    result.thresholdRationale,
    '',
    checksTable(result.checks),
  ].join('\n');
}

function renderSoak(result) {
  return [
    '## Soak',
    '',
    environmentLine(result.environment),
    '',
    `Command: \`${result.command}\`. ${result.description}`,
    '',
    table(['Window', 'Requests', 'p50 ms', 'p95 ms', 'p99 ms', '5xx', 'RSS MB', 'Heap MB (after GC)', 'Handles', 'DB MB', 'WAL MB', 'Loop delay p99 ms'], result.windows.map((window) => [
      window.index, window.requests, window.latencyMs.p50, window.latencyMs.p95, window.latencyMs.p99, window.serverErrors,
      window.rssMb, window.heapUsedMb, window.handles, window.dbMb, window.walMb, window.eventLoopDelayP99Ms,
    ])),
    '',
    '### Thresholds',
    '',
    result.thresholdRationale,
    '',
    checksTable(result.checks),
  ].join('\n');
}

function renderFault(result) {
  return [
    '## Fault',
    '',
    environmentLine(result.environment),
    '',
    `Command: \`${result.command}\`. ${result.description}`,
    '',
    ...result.scenarios.flatMap((scenario) => [
      `### ${scenario.title}`,
      '',
      scenario.description,
      '',
      ...(scenario.skipped ? [`Not run: ${scenario.skipped}`, ''] : [checksTable(scenario.checks), '']),
    ]),
  ].join('\n');
}

/** The report, rendered from the stored results only. */
/** What the runs found in the server, and what they do not cover. Kept with the generator so the report states it every time. */
const FINDINGS = [
  '## Findings',
  '',
  'Defects these runs found, each fixed in the server with a regression test in `packages/server/test`:',
  '',
  '- **SIGTERM skipped graceful shutdown.** A dependency loaded by the executor (`@strands-agents/harness`) installs its own SIGTERM/SIGINT handler that calls `process.exit(0)`, so in-flight requests were cut and the queue was never drained. The server now owns those signals (`shutdown-signals.ts`; `shutdown-signals.test.ts`).',
  '- **Shutdown hung while a caller waited on a run.** A buffered `POST /api/executions` or a goal evolution held `app.close()` open until the supervisor killed the process. Waiters are now answered `503 SERVER_STOPPING` with `Retry-After` and the job id, and the job resumes after restart (`durable-execution-service.test.ts`, `execution-route.test.ts`).',
  '- **The durable worker multiplied its poll loops.** Every finished job started another permanent poll chain: about 1,000 queue polls per second and 400+ timers after 100 jobs. It now keeps exactly one pending poll (`durable-execution-worker.test.ts`).',
  '- **A transient `SQLITE_BUSY` crashed the server.** A failed queue poll, and a failed retention sweep, threw out of a timer as an uncaught exception. Both now log and retry, the poll with bounded backoff (`durable-execution-worker.test.ts`, `retention-sweeper.test.ts`).',
  '- **Every authenticated read was a database write.** Each request stamped the API key\'s last-used time, so reads failed while another process held the write lock. It is now refreshed at most once a minute, and failing to record it never fails the request (`auth-middleware.test.ts`).',
  '- **A full log disk hung the server.** pino\'s default destination threw the write error as an uncaught exception and its exit hook then retried the unwritten lines forever. The server now logs through a destination that handles write errors and bounds what it holds (`log-destination.test.ts`).',
  '- **Some errors were not the envelope.** Unknown routes answered with Fastify\'s default body, and a malformed URL echoed the URL back. Both now answer `{ error: { code, message } }` (`wiring-error-handler.test.ts`).',
  '- **A job handed back before it ran kept a start time.** It now reports none, so queue-wait figures are not understated (`execution-job.test.ts`).',
  '- **The dataset lists returned every row.** `GET /api/datasets/:id/cases` and `GET /api/datasets?capabilityId=` grew with the data: the load run fell to 677 req/s as the mix filled one dataset, and the first full soak, which sent every case to one dataset, saw p95 rise from 3.2 ms to 36.4 ms as it reached about 4,200 cases. Both now return one page of at most 100 rows with the total (`dataset-pagination.test.ts`); the same load mix now sustains over 2,000 req/s with every route at the same latency.',
  '',
  'Open findings (not changed here):',
  '',
  '- better-sqlite3 is synchronous: while another process holds the write lock, a write waits out the busy timeout (`PROMPTSHEON_DB_BUSY_TIMEOUT_MS`, 250 ms by default) on the event loop, and every other request waits behind it; the lock scenario measures that stall. The write is then refused with `503 DATABASE_BUSY` and `Retry-After: 1`, which the console, SDK and CLI retry when repeating it cannot do anything twice ([the contract](evidence.md#a-locked-database-503-database_busy); `database-busy.test.ts`, and the retries in `frontend/src/lib/busy-retry.test.mjs`, `packages/sdk/test/busy-retry.test.ts` and `packages/cli/test/busy-retry.test.ts`). Evidence refused by the lock is kept and written in order once it is released, within the sink\'s bound (`evidence-sink.test.ts`). Migrations at boot wait for the lock up to `PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS` instead, so a second server waits and then finds nothing pending ([migration rollback](migration-rollback.md#how-migrations-are-applied); `migration-lock.test.ts`).',
  '- After `kill -9`, a running job is reclaimed only when its lease expires: 30 s by default (`PROMPTSHEON_EXECUTION_LEASE_MS`), renewed every 10 s while the job runs, so recovery takes up to one lease plus a queue poll, and a live job\'s lease is never taken (`execution-lease-heartbeat.test.ts`). A graceful stop hands the job back at once.',
  '',
  'Not covered by these runs:',
  '',
  '- Model-backed execution: no model is called, so jobs fail closed without a key, and the numbers exclude provider latency.',
  '- Multiple server processes, multiple hosts or a network between client and server: each run is one process on one machine, driven over loopback.',
  '- Disk-full runs on macOS only (it needs `hdiutil`); elsewhere the scenario is reported as skipped.',
  '- The server runs from TypeScript source through tsx rather than a built bundle, so absolute numbers are for comparing runs on one machine, not capacity planning.',
].join('\n');

export function renderReport() {
  const stored = (kind) => {
    const path = join(RESULTS_DIRECTORY, `${kind}.json`);
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
  };
  const load = stored('load');
  const soak = stored('soak');
  const fault = stored('fault');
  const summaryRow = (name, command, result, checks) => [name, `\`${command}\``, result ? result.environment.capturedAt : 'not run', result ? `${checks.filter((item) => item.passed).length}/${checks.length}` : '—', result ? (checks.every((item) => item.passed) ? 'pass' : '**FAIL**') : '—'];
  const faultChecks = fault ? fault.scenarios.flatMap((scenario) => scenario.checks ?? []) : [];
  return `${[
    '# Load, soak and fault results',
    '',
    '<!-- Generated by scripts/load-test.mjs, scripts/soak-test.mjs and scripts/fault-test.mjs from',
    '     docs/operations/load-soak-fault/*.json. Do not edit by hand: re-run the scripts. -->',
    '',
    'Each run boots the real server from source on a throwaway SQLite database in production mode',
    '(authentication on, strict configuration), onboards an admin through the public bootstrap API and',
    'drives it over HTTP. The server environment is built from scratch, so no model key reaches it,',
    'and every model base URL points at a local tripwire that counts requests: a run fails if the',
    'tripwire saw any, which proves no model was called. Every response body is audited for leaked',
    'stack traces, file paths, SQL or SQLite internals and credentials, every API error must be the',
    '`{ error: { code, message } }` envelope, and the server log must never contain a run secret.',
    'These are local, manual runs; CI does not run them.',
    '',
    table(['Run', 'Command', 'Captured', 'Checks passed', 'Result'], [
      summaryRow('Load', 'pnpm -s load', load, load?.checks ?? []),
      summaryRow('Soak', 'pnpm -s soak', soak, soak?.checks ?? []),
      summaryRow('Fault', 'pnpm -s fault', fault, faultChecks),
    ]),
    '',
    load ? renderLoad(load) : '## Load\n\nNot run yet.',
    '',
    soak ? renderSoak(soak) : '## Soak\n\nNot run yet.',
    '',
    fault ? renderFault(fault) : '## Fault\n\nNot run yet.',
    '',
    FINDINGS,
  ].join('\n')}\n`;
}
