/**
 * Live evaluation runner.
 *
 *   pnpm eval:live                 run every case, 3 trials, write results/<date>.{json,md}
 *   pnpm eval:record               same with 1 trial, saving replay fixtures
 *   --trials N  --split dev|heldout  --cases a,b  --concurrency N
 *   --record           save the first passing trial of each case as test/replay/fixtures/<case>.json
 *   --record-failures  save the first failing trial as <case>.failing.json
 *
 * Every model call goes through the spend ledger (hard cap, see ledger.ts).
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createModel } from '../src/agents/model.js';
import { PRICE_TABLE_VERSION } from '../src/llm/pricing.js';
import { SpendCapError, SpendLedger, SPEND_CAP_USD } from './ledger.js';
import { combineObservers, ledgerObserver, ObservedModel, recordingObserver, serializeFixture, type Fixture, type RecordedTurn } from './models.js';
import { renderMarkdown, type CaseRecord, type Provenance, type Report } from './report.js';
import { buildEvalConfig, EVAL_MAX_TOKENS, EVAL_MODEL_ID, runCase, type CaseOutcome } from './run-case.js';
import { loadCases, type EvalCase } from './schema.js';

const EVALS_DIR = fileURLToPath(new URL('.', import.meta.url));
const SERVER_DIR = join(EVALS_DIR, '..');
const REPO_ROOT = join(SERVER_DIR, '..', '..');
const LEDGER_PATH = join(EVALS_DIR, '.ledger.json');
const RESULTS_DIR = join(EVALS_DIR, 'results');
const FIXTURES_DIR = join(SERVER_DIR, 'test', 'replay', 'fixtures');
const DEFAULT_TRIALS = 3;
const DEFAULT_CONCURRENCY = 4;
const CASE_FILES = ['tool-use', 'multi-node', 'refusal', 'injection', 'planner', 'compiler'] as const;

interface Options {
  trials: number;
  split: 'dev' | 'heldout' | 'all';
  only: string[] | undefined;
  record: boolean;
  recordFailures: boolean;
  concurrency: number;
}

function parseArgs(argv: readonly string[]): Options {
  const options: Options = { trials: DEFAULT_TRIALS, split: 'all', only: undefined, record: false, recordFailures: false, concurrency: DEFAULT_CONCURRENCY };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = (): string => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`${flag} needs a value`);
      index += 1;
      return next;
    };
    if (flag === '--trials') options.trials = Number.parseInt(value(), 10);
    else if (flag === '--split') options.split = value() as Options['split'];
    else if (flag === '--cases') options.only = value().split(',');
    else if (flag === '--concurrency') options.concurrency = Number.parseInt(value(), 10);
    else if (flag === '--record') options.record = true;
    else if (flag === '--record-failures') options.recordFailures = true;
    else throw new Error(`unknown argument: ${flag}`);
  }
  if (!Number.isInteger(options.trials) || options.trials < 1) throw new Error('--trials must be a positive integer');
  if (!['dev', 'heldout', 'all'].includes(options.split)) throw new Error('--split must be dev, heldout or all');
  return options;
}

/** Reads ANTHROPIC_API_KEY from the environment or the repo `.env`, without ever printing it. */
function readApiKey(): string {
  const fromEnv = process.env['ANTHROPIC_API_KEY'];
  if (fromEnv) return fromEnv;
  const line = readFileSync(join(REPO_ROOT, '.env'), 'utf8').split('\n').find((candidate) => candidate.startsWith('ANTHROPIC_API_KEY='));
  const key = line?.slice('ANTHROPIC_API_KEY='.length).trim().replace(/^["']|["']$/g, '');
  if (!key) throw new Error('ANTHROPIC_API_KEY is not set in the environment or the repo .env');
  return key;
}

function provenance(): Provenance {
  const sdkPackage = JSON.parse(readFileSync(join(SERVER_DIR, 'node_modules', '@strands-agents', 'sdk', 'package.json'), 'utf8')) as { version: string };
  const hash = createHash('sha256');
  for (const file of ['src/agents/planner/planner.ts', 'src/agents/compiler/compiler.ts', 'src/agents/executor/prompt.ts']) hash.update(readFileSync(join(SERVER_DIR, file)));
  for (const file of CASE_FILES) hash.update(readFileSync(join(EVALS_DIR, 'cases', `${file}.json`)));
  return {
    modelId: EVAL_MODEL_ID,
    maxTokens: EVAL_MAX_TOKENS,
    promptHash: hash.digest('hex').slice(0, 16),
    sdkVersion: sdkPackage.version,
    nodeVersion: process.version,
    priceTableVersion: PRICE_TABLE_VERSION,
    gitSha: execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim(),
    date: new Date().toLocaleDateString('sv'),
  };
}

function summarize(outcome: CaseOutcome): CaseRecord['trials'][number] {
  return {
    passed: outcome.passed,
    modelCalls: outcome.modelCalls,
    costUsd: outcome.costUsd,
    latencyMs: outcome.latencyMs,
    output: outcome.output.slice(0, 1500),
    ...(outcome.error ? { error: outcome.error } : {}),
    failedChecks: outcome.checks.filter((check) => !check.passed).map((check) => `${check.name}: ${check.detail}`),
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const apiKey = readApiKey();
  const config = buildEvalConfig(apiKey);
  const ledger = new SpendLedger(LEDGER_PATH);
  const cases = loadCases().filter((c) => (options.split === 'all' || c.split === options.split) && (options.only === undefined || options.only.includes(c.id)));
  console.log(`running ${cases.length} case(s) x ${options.trials} trial(s); ledger spent $${ledger.spentUsd.toFixed(4)} of $${SPEND_CAP_USD}`);

  const records = new Map<string, CaseRecord>();
  const fixtures = new Map<string, Fixture>();
  const failingFixtures = new Map<string, Fixture>();
  const skippedForBudget = new Set<string>();
  let capReached = false;

  const runTrial = async (evalCase: EvalCase, trial: number): Promise<void> => {
    if (capReached) {
      skippedForBudget.add(evalCase.id);
      return;
    }
    const streams: Record<string, RecordedTurn[]> = {};
    const source = (key: string) => {
      const turns = (streams[key] ??= []);
      return new ObservedModel(
        createModel(config, { provider: 'anthropic', modelId: EVAL_MODEL_ID, maxTokens: EVAL_MAX_TOKENS }),
        combineObservers(ledgerObserver(ledger, `${evalCase.id}#${trial}`, EVAL_MODEL_ID, EVAL_MAX_TOKENS), recordingObserver(turns)),
      );
    };
    const outcome = await runCase(evalCase, config, source, trial);
    if (outcome.error?.includes(SpendCapError.name) || outcome.checks.some((check) => check.detail.includes('spend cap reached'))) {
      capReached = true;
      skippedForBudget.add(evalCase.id);
      return;
    }
    const record = records.get(evalCase.id) ?? { caseId: evalCase.id, category: evalCase.category, split: evalCase.split, trials: [] };
    record.trials.push(summarize(outcome));
    records.set(evalCase.id, record);
    if (options.record && outcome.passed && !fixtures.has(evalCase.id)) {
      fixtures.set(evalCase.id, { caseId: evalCase.id, modelId: EVAL_MODEL_ID, recordedAt: new Date().toISOString(), streams });
    }
    if (options.recordFailures && !outcome.passed && !failingFixtures.has(evalCase.id)) {
      failingFixtures.set(evalCase.id, { caseId: evalCase.id, modelId: EVAL_MODEL_ID, recordedAt: new Date().toISOString(), streams });
    }
    const failures = outcome.checks.filter((check) => !check.passed).map((check) => `${check.name}: ${check.detail}`).join(' | ');
    console.log(`\n${outcome.passed ? 'PASS' : 'FAIL'} ${evalCase.id} trial ${trial} calls=${outcome.modelCalls} $${outcome.costUsd.toFixed(5)} ${failures}`);
  };

  const queue = cases.flatMap((evalCase) => Array.from({ length: options.trials }, (_, index) => ({ evalCase, trial: index + 1 })));
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency) }, async () => {
    for (let job = queue.shift(); job !== undefined; job = queue.shift()) await runTrial(job.evalCase, job.trial);
  }));

  const report: Report = {
    provenance: provenance(),
    trialsPerCase: options.trials,
    spendUsd: ledger.spentUsd,
    cases: cases.flatMap((c) => records.get(c.id) ?? []),
    skippedForBudget: [...skippedForBudget],
  };
  mkdirSync(RESULTS_DIR, { recursive: true });
  const isFullRun = options.split === 'all' && options.only === undefined;
  if (isFullRun) {
    writeFileSync(join(RESULTS_DIR, `${report.provenance.date}.json`), `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(join(RESULTS_DIR, `${report.provenance.date}.md`), renderMarkdown(report));
  }
  if (options.record || options.recordFailures) {
    mkdirSync(FIXTURES_DIR, { recursive: true });
    for (const [caseId, fixture] of fixtures) writeFileSync(join(FIXTURES_DIR, `${caseId}.json`), serializeFixture(fixture, [apiKey]));
    for (const [caseId, fixture] of failingFixtures) writeFileSync(join(FIXTURES_DIR, `${caseId}.failing.json`), serializeFixture(fixture, [apiKey]));
    console.log(`recorded ${fixtures.size} passing and ${failingFixtures.size} failing fixture(s)`);
  }
  console.log(renderMarkdown(report));
}

// Open handles (provider sockets, the hub heartbeat) must not keep the process alive after the report is written.
main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
