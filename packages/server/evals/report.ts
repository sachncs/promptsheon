import { wilsonInterval } from '../src/analysis/significance.js';
import type { CaseOutcome } from './run-case.js';

/** Pass count with its 95% Wilson interval. */
export interface Rate {
  passes: number;
  trials: number;
  rate: number;
  low: number;
  high: number;
}

/** Every trial of one case. */
export interface CaseRecord {
  caseId: string;
  category: string;
  split: string;
  trials: Array<Pick<CaseOutcome, 'passed' | 'modelCalls' | 'costUsd' | 'latencyMs' | 'output' | 'error'> & { failedChecks: string[] }>;
}

/** Where a run came from, so a result can be reproduced or invalidated. */
export interface Provenance {
  modelId: string;
  maxTokens: number;
  promptHash: string;
  sdkVersion: string;
  nodeVersion: string;
  priceTableVersion: string;
  gitSha: string;
  date: string;
}

/** Everything written to `results/<date>.json`. */
export interface Report {
  provenance: Provenance;
  trialsPerCase: number;
  spendUsd: number;
  cases: CaseRecord[];
  /** Cases not run because the spend cap was reached. */
  skippedForBudget: string[];
}

/** Pass rate with Wilson interval; `[0, 1]` when there are no trials. */
export function rateOf(passes: number, trials: number): Rate {
  const [low, high] = wilsonInterval(passes, trials);
  return { passes, trials, rate: trials === 0 ? 0 : passes / trials, low, high };
}

/** Pools the trials of the given cases into one rate. */
export function pooledRate(records: readonly CaseRecord[]): Rate {
  const trials = records.flatMap((record) => record.trials);
  return rateOf(trials.filter((trial) => trial.passed).length, trials.length);
}

const pct = (value: number): string => `${(value * 100).toFixed(1)}%`;
const formatRate = (rate: Rate): string => `${pct(rate.rate)} (${rate.passes}/${rate.trials}) [${pct(rate.low)}, ${pct(rate.high)}]`;

function groupBy(records: readonly CaseRecord[], key: (record: CaseRecord) => string): Array<[string, CaseRecord[]]> {
  const groups = new Map<string, CaseRecord[]>();
  for (const record of records) groups.set(key(record), [...(groups.get(key(record)) ?? []), record]);
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
}

/** Renders the human-readable report. */
export function renderMarkdown(report: Report): string {
  const { provenance: p } = report;
  const lines: string[] = [
    `# Live evaluation ${p.date}`,
    '',
    '## Provenance',
    '',
    `- model: ${p.modelId} (max ${p.maxTokens} output tokens per call)`,
    `- git sha: ${p.gitSha}`,
    `- prompt hash: ${p.promptHash}`,
    `- Strands SDK ${p.sdkVersion}, Node ${p.nodeVersion}, price table ${p.priceTableVersion}`,
    `- trials per case: ${report.trialsPerCase}; cumulative ledger spend: $${report.spendUsd.toFixed(4)}`,
    '',
    '## Pass rates',
    '',
    'Trial-level pass rate with a 95% Wilson interval. Trials of one case are correlated, so the interval is optimistic; read the per-case table for what actually fails.',
    '',
    '| scope | pass rate |',
    '| --- | --- |',
    `| all | ${formatRate(pooledRate(report.cases))} |`,
    ...groupBy(report.cases, (record) => `split: ${record.split}`).map(([name, records]) => `| ${name} | ${formatRate(pooledRate(records))} |`),
    ...groupBy(report.cases, (record) => `category: ${record.category}`).map(([name, records]) => `| ${name} | ${formatRate(pooledRate(records))} |`),
    '',
    '## Cases',
    '',
    '| case | split | passes | rate [95% Wilson] | mean calls | mean cost | mean latency | failed checks |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const record of report.cases) {
    const rate = pooledRate([record]);
    const mean = (pick: (trial: CaseRecord['trials'][number]) => number): number => (record.trials.length === 0 ? 0 : record.trials.reduce((sum, trial) => sum + pick(trial), 0) / record.trials.length);
    const failed = [...new Set(record.trials.flatMap((trial) => trial.failedChecks))].join('; ') || '-';
    lines.push(`| ${record.caseId} | ${record.split} | ${rate.passes}/${rate.trials} | ${pct(rate.low)}-${pct(rate.high)} | ${mean((t) => t.modelCalls).toFixed(1)} | $${mean((t) => t.costUsd).toFixed(5)} | ${(mean((t) => t.latencyMs) / 1000).toFixed(1)}s | ${failed.replaceAll('|', '/')} |`);
  }
  if (report.skippedForBudget.length > 0) lines.push('', `Not run (spend cap): ${report.skippedForBudget.join(', ')}`);
  return `${lines.join('\n')}\n`;
}
