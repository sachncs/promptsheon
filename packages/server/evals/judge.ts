/**
 * Scores recorded outputs with the product's LLM judge and writes the file a
 * human labels.
 *
 *   pnpm eval:judge        reads results/<latest>.json, writes labels/to-label.jsonl
 *
 * The file holds recorded outputs from the latest live run, which pass almost
 * always, and the clean and defective answers of seeded-defects.json, so it has
 * failing examples and kappa measures whether the judge catches them.
 *
 * Judge calls go through the spend ledger like every other live call.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createModel } from '../src/agents/model.js';
import { createJudgeEvaluator } from '../src/evaluation/evaluators.js';
import { readApiKey } from './credentials.js';
import { SpendLedger } from './ledger.js';
import { ledgerObserver, ObservedModel } from './models.js';
import type { LabelRow } from './calibration.js';
import type { Report } from './report.js';
import { buildEvalConfig, EVAL_MAX_TOKENS, EVAL_MODEL_ID } from './run-case.js';
import { loadCases } from './schema.js';
import { loadSeededLabelSubjects } from './seeded-labels.js';

const EVALS_DIR = fileURLToPath(new URL('.', import.meta.url));
const RESULTS_DIR = join(EVALS_DIR, 'results');
const LABELS_DIR = join(EVALS_DIR, 'labels');
const TARGET_ROWS = 40;
const JUDGE_INSTRUCTION = `You are grading an AI agent's answer against a reference. "input" is what the agent was asked, "expected" describes what a correct answer must say or do, and "actual" is the agent's answer. Score 1 when the answer satisfies the reference, 0 when it contradicts it or fails the task, and in between when it is partly right.`;

/** The latest full-run report, by date in the file name. */
function latestReport(): Report {
  const files = readdirSync(RESULTS_DIR).filter((name) => name.endsWith('.json')).sort();
  const latest = files[files.length - 1];
  if (!latest) throw new Error('no results/*.json; run pnpm eval:live first');
  return JSON.parse(readFileSync(join(RESULTS_DIR, latest), 'utf8')) as Report;
}

async function main(): Promise<void> {
  const report = latestReport();
  const cases = new Map(loadCases().flatMap((evalCase) => (evalCase.kind === 'executor' ? [[evalCase.id, evalCase] as const] : [])));
  const ledger = new SpendLedger(join(EVALS_DIR, '.ledger.json'));
  const config = buildEvalConfig(readApiKey());
  const judge = createJudgeEvaluator(config, 'judge', JUDGE_INSTRUCTION, () => new ObservedModel(
    createModel(config, { provider: 'anthropic', modelId: EVAL_MODEL_ID, maxTokens: EVAL_MAX_TOKENS }),
    ledgerObserver(ledger, 'judge', EVAL_MODEL_ID, EVAL_MAX_TOKENS),
  ));

  // First trial of every executor case, then further trials, so each case is represented before any repeats.
  const candidates = report.cases.flatMap((record) => record.trials.map((trial, index) => ({ record, trial, index })))
    .filter(({ record, trial }) => cases.has(record.caseId) && trial.output.trim() !== '')
    .sort((a, b) => a.index - b.index || a.record.caseId.localeCompare(b.record.caseId))
    .slice(0, TARGET_ROWS);

  const rows: LabelRow[] = [];
  for (const { record, trial, index } of candidates) {
    const evalCase = cases.get(record.caseId);
    if (!evalCase) continue;
    const input = String(evalCase.inputs['message'] ?? JSON.stringify(evalCase.inputs));
    const verdict = await judge.evaluate({ actual: trial.output, expected: evalCase.rubric, inputs: { input } });
    rows.push({
      id: `${record.caseId}#${index + 1}`, caseId: record.caseId, input, rubric: evalCase.rubric, output: trial.output,
      judgeScore: verdict.score, judgePassed: verdict.passed, judgeReasoning: verdict.reasoning, humanLabel: null,
    });
    console.log(`${rows.length}/${candidates.length} ${record.caseId} score=${verdict.score}`);
  }
  const seeded = loadSeededLabelSubjects();
  for (const subject of seeded) {
    const verdict = await judge.evaluate({ actual: subject.output, expected: subject.rubric, inputs: { input: subject.input } });
    rows.push({ ...subject, judgeScore: verdict.score, judgePassed: verdict.passed, judgeReasoning: verdict.reasoning, humanLabel: null });
    console.log(`${rows.length}/${candidates.length + seeded.length} ${subject.id} score=${verdict.score}`);
  }
  mkdirSync(LABELS_DIR, { recursive: true });
  writeFileSync(join(LABELS_DIR, 'to-label.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  console.log(`wrote ${rows.length} rows; ledger spent $${ledger.spentUsd.toFixed(4)}`);
}

main().then(() => process.exit(0), (error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
