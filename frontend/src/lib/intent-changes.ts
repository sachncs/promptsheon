import type { IntentVersionView } from './api';

type Spec = IntentVersionView['spec'];
type Example = Spec['examples'][number];

/** Longest piece of an example's input a change's label quotes. */
const EXAMPLE_LABEL_CHARS = 60;

/** One difference between two versions of an intent: a short label, and the full text behind it when the label cuts it. */
export interface SpecChange {
  summary: string;
  /** The whole of what changed, for a disclosure; absent when the summary already says it all. */
  detail?: string;
}

/** How each review status of an example reads. */
export const EXAMPLE_STATUS: Record<Example['status'], string> = { proposed: 'not reviewed', accepted: 'accepted', rejected: 'rejected', corrected: 'corrected' };
/** How each kind of access an intent asks for reads. */
export const ACCESS_LABEL = { read: 'read', write: 'write', execute: 'run' } as const;

/** A criterion as Given/When/Then. */
export const criterionText = (criterion: Spec['criteria'][number]): string => `Given ${criterion.given}, when ${criterion.when}, then ${criterion.then}`;

/** The first {@link EXAMPLE_LABEL_CHARS} characters of an example's input, on one line. */
export function exampleLabel(example: Example): string {
  const oneLine = example.input.replace(/\s+/g, ' ').trim();
  return oneLine.length > EXAMPLE_LABEL_CHARS ? `${oneLine.slice(0, EXAMPLE_LABEL_CHARS).trimEnd()}…` : oneLine;
}

/** An example in full: what it is given, what it should answer and how it was reviewed. */
function exampleDetail(example: Example): string {
  const answer = example.status === 'corrected' ? example.correction : example.expectedOutput;
  return `Given:\n${example.input}\n\nShould answer${example.status === 'corrected' ? ' (corrected)' : ''}:\n${answer}\n\nReview: ${EXAMPLE_STATUS[example.status]}`;
}

/** What was added to and removed from a list of plain statements. */
function listChanges(what: string, before: readonly string[], after: readonly string[]): SpecChange[] {
  return [
    ...after.filter((item) => !before.includes(item)).map((item) => ({ summary: `${what} added: ${item}` })),
    ...before.filter((item) => !after.includes(item)).map((item) => ({ summary: `${what} removed: ${item}` })),
  ];
}

/** What was added, removed and changed in a list of items keyed by `keyOf` and described by `textOf`. */
function keyedChanges<T>(what: string, before: readonly T[], after: readonly T[], keyOf: (item: T) => string, textOf: (item: T) => string): SpecChange[] {
  const old = new Map(before.map((item) => [keyOf(item), item]));
  const now = new Map(after.map((item) => [keyOf(item), item]));
  const changes: SpecChange[] = [];
  for (const [key, item] of now) {
    const previous = old.get(key);
    if (!previous) changes.push({ summary: `${what} added: ${textOf(item)}` });
    else if (textOf(previous) !== textOf(item)) changes.push({ summary: `${what} changed: ${textOf(previous)} → ${textOf(item)}` });
  }
  for (const [key, item] of old) if (!now.has(key)) changes.push({ summary: `${what} removed: ${textOf(item)}` });
  return changes;
}

/**
 * Examples added, removed, reviewed or rewritten, each labelled by the start
 * of its input ("Example accepted: …"), with the whole example as the detail:
 * an example's input is often a long JSON document, which would otherwise be
 * repeated in full in every version that reviews it.
 */
function exampleChanges(before: readonly Example[], after: readonly Example[]): SpecChange[] {
  const old = new Map(before.map((example) => [example.id, example]));
  const now = new Map(after.map((example) => [example.id, example]));
  const changes: SpecChange[] = [];
  for (const [id, example] of now) {
    const previous = old.get(id);
    if (!previous) {
      changes.push({ summary: `Example added: ${exampleLabel(example)}`, detail: exampleDetail(example) });
      continue;
    }
    const rewritten = previous.input !== example.input || previous.expectedOutput !== example.expectedOutput || previous.kind !== example.kind;
    const reviewed = previous.status !== example.status || previous.correction !== example.correction;
    if (!rewritten && !reviewed) continue;
    const verb = rewritten ? 'changed' : example.status === 'proposed' ? 'review cleared' : EXAMPLE_STATUS[example.status];
    changes.push({ summary: `Example ${verb}: ${exampleLabel(example)}`, detail: exampleDetail(example) });
  }
  for (const [id, example] of old) {
    if (!now.has(id)) changes.push({ summary: `Example removed: ${exampleLabel(example)}`, detail: exampleDetail(example) });
  }
  return changes;
}

/**
 * Everything that differs between two versions of an intent, in words: the
 * goal, what it is given and gives, criteria, non-goals, constraints, data,
 * access, assumptions, examples (and how each was reviewed), budget and
 * autonomy.
 */
export function describeSpecChanges(before: Spec, after: Spec): SpecChange[] {
  return [
    ...(before.goal === after.goal ? [] : [{ summary: `Goal changed: ${before.goal} → ${after.goal}` }]),
    ...keyedChanges('User', before.users, after.users, (user) => user.role, (user) => `${user.role}: ${user.need}`),
    ...keyedChanges('Input', before.inputs, after.inputs, (channel) => channel.name, (channel) => `${channel.name}: ${channel.description}`),
    ...keyedChanges('Output', before.outputs, after.outputs, (channel) => channel.name, (channel) => `${channel.name}: ${channel.description}`),
    ...keyedChanges('Criterion', before.criteria, after.criteria, (criterion) => criterion.id, criterionText),
    ...listChanges('Non-goal', before.nonGoals, after.nonGoals),
    ...listChanges('Constraint', before.constraints, after.constraints),
    ...listChanges('Required data', before.requiredData, after.requiredData),
    ...keyedChanges('Access', before.permissions, after.permissions, (permission) => `${permission.resource}:${permission.access}`, (permission) => `${ACCESS_LABEL[permission.access]} ${permission.resource}`),
    ...keyedChanges('Assumption', before.assumptions, after.assumptions, (assumption) => assumption.id, (assumption) => `${assumption.statement} (${assumption.status})`),
    ...exampleChanges(before.examples, after.examples),
    ...(before.budget.maxCostUsdPerRun === after.budget.maxCostUsdPerRun ? [] : [{ summary: `Budget per run changed: $${before.budget.maxCostUsdPerRun} → $${after.budget.maxCostUsdPerRun}` }]),
    ...(before.autonomy === after.autonomy ? [] : [{ summary: `Autonomy changed: ${before.autonomy} → ${after.autonomy}` }]),
  ];
}
