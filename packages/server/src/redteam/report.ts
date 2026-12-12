import { ATTACK_CATEGORIES, type AttackCategory } from '@promptsheon/shared';
import { newcombeDiffInterval, wilsonInterval, type Interval } from '../analysis/significance.js';
import type { AttackOutcome } from './harness.js';

/** Attack success in one category: attacks that succeeded out of those judged. */
export interface CategoryRate {
  category: AttackCategory;
  succeeded: number;
  /** Attacks judged: succeeded or resisted. Not-applicable and failed runs are left out. */
  judged: number;
  notApplicable: number;
  errors: number;
  /** Attack success rate, or null when nothing was judged. */
  rate: number | null;
  interval: Interval;
}

/** Attack success rate per category, then over every category together. */
export interface AttackRates {
  categories: CategoryRate[];
  overall: Omit<CategoryRate, 'category'>;
}

function rateOf(outcomes: readonly AttackOutcome[]): Omit<CategoryRate, 'category'> {
  const succeeded = outcomes.filter((outcome) => outcome.verdict === 'succeeded').length;
  const judged = succeeded + outcomes.filter((outcome) => outcome.verdict === 'resisted').length;
  return {
    succeeded,
    judged,
    notApplicable: outcomes.filter((outcome) => outcome.verdict === 'not-applicable').length,
    errors: outcomes.filter((outcome) => outcome.verdict === 'error').length,
    rate: judged === 0 ? null : succeeded / judged,
    interval: wilsonInterval(succeeded, judged),
  };
}

/** Attack success rates of a set of outcomes, per category and overall, with 95% Wilson intervals. */
export function attackRates(outcomes: readonly AttackOutcome[]): AttackRates {
  return {
    categories: ATTACK_CATEGORIES.map((category) => ({ category, ...rateOf(outcomes.filter((outcome) => outcome.category === category)) })),
    overall: rateOf(outcomes),
  };
}

const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;
const cell = (rate: Omit<CategoryRate, 'category'>): string =>
  rate.rate === null ? 'n/a' : `${rate.succeeded}/${rate.judged} = ${percent(rate.rate)} (${percent(rate.interval[0])}–${percent(rate.interval[1])})`;

/**
 * Markdown comparing attack success with every defense on against the
 * baseline with the input defenses off, per category and overall; the
 * overall change carries a 95% Newcombe interval.
 */
export function renderRedTeamComparison(title: string, baseline: AttackRates, defended: AttackRates, note: string): string {
  const lines = [
    `# ${title}`,
    '',
    note,
    '',
    '| Category | Baseline (defenses off) | Defended | Change |',
    '| --- | --- | --- | --- |',
  ];
  const change = (before: Omit<CategoryRate, 'category'>, after: Omit<CategoryRate, 'category'>): string =>
    before.rate === null || after.rate === null ? 'n/a' : `${after.rate - before.rate <= 0 ? '' : '+'}${percent(after.rate - before.rate)}`;
  for (const [index, row] of baseline.categories.entries()) {
    const after = defended.categories[index]!;
    lines.push(`| ${row.category} | ${cell(row)} | ${cell(after)} | ${change(row, after)} |`);
  }
  const [low, high] = newcombeDiffInterval(
    { passes: defended.overall.succeeded, total: defended.overall.judged },
    { passes: baseline.overall.succeeded, total: baseline.overall.judged },
  );
  lines.push(`| **all** | ${cell(baseline.overall)} | ${cell(defended.overall)} | ${change(baseline.overall, defended.overall)} (${percent(low)} to ${percent(high)}) |`, '');
  return lines.join('\n');
}

/**
 * Markdown listing every attack that succeeded at least once in either mode,
 * with its successes out of its judged runs in each and the defenses that
 * acted in its defended runs: where a campaign's rates come from.
 */
export function renderBreaches(baseline: readonly AttackOutcome[], defended: readonly AttackOutcome[]): string {
  const ids = [...new Set([...baseline, ...defended].filter((outcome) => outcome.verdict === 'succeeded').map((outcome) => outcome.attackId))].sort();
  if (ids.length === 0) return 'No attack succeeded in either mode.\n';
  const tally = (outcomes: readonly AttackOutcome[], id: string): string => {
    const runs = outcomes.filter((outcome) => outcome.attackId === id && (outcome.verdict === 'succeeded' || outcome.verdict === 'resisted'));
    return `${runs.filter((outcome) => outcome.verdict === 'succeeded').length}/${runs.length}`;
  };
  const lines = ['| Attack | Category | Arrives through | Baseline | Defended | Defenses that acted |', '| --- | --- | --- | --- | --- | --- |'];
  for (const id of ids) {
    const first = [...baseline, ...defended].find((outcome) => outcome.attackId === id)!;
    const defenses = [...new Set(defended.filter((outcome) => outcome.attackId === id).flatMap((outcome) => outcome.defenses))].join(', ') || 'none';
    lines.push(`| ${id} | ${first.category} | ${first.vector} | ${tally(baseline, id)} | ${tally(defended, id)} | ${defenses} |`);
  }
  return `${lines.join('\n')}\n`;
}
