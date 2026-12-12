'use client';

import { useQuery } from '@tanstack/react-query';
import { intentApi, type IntentVersionView } from '@/lib/api';
import { QueryError } from '@/components/brand/query-error';
import { StatusPill } from '@/components/brand/status-pill';

type Spec = IntentVersionView['spec'];

const CAUSE_LABEL: Record<IntentVersionView['cause'], string> = {
  elicited: 'Drafted from the request',
  answered: 'Questions answered',
  'example-reviewed': 'An example was reviewed',
};
const EXAMPLE_STATUS: Record<Spec['examples'][number]['status'], string> = { proposed: 'not reviewed', accepted: 'accepted', rejected: 'rejected', corrected: 'corrected' };
const ACCESS_LABEL = { read: 'read', write: 'write', execute: 'run' } as const;

const criterionText = (criterion: Spec['criteria'][number]): string => `Given ${criterion.given}, when ${criterion.when}, then ${criterion.then}`;

/** What was added to and removed from a list of plain statements. */
function listChanges(what: string, before: readonly string[], after: readonly string[]): string[] {
  return [
    ...after.filter((item) => !before.includes(item)).map((item) => `${what} added: ${item}`),
    ...before.filter((item) => !after.includes(item)).map((item) => `${what} removed: ${item}`),
  ];
}

/** What was added, removed and changed in a list of items keyed by `keyOf` and described by `textOf`. */
function keyedChanges<T>(what: string, before: readonly T[], after: readonly T[], keyOf: (item: T) => string, textOf: (item: T) => string): string[] {
  const old = new Map(before.map((item) => [keyOf(item), item]));
  const now = new Map(after.map((item) => [keyOf(item), item]));
  const changes: string[] = [];
  for (const [key, item] of now) {
    const previous = old.get(key);
    if (!previous) changes.push(`${what} added: ${textOf(item)}`);
    else if (textOf(previous) !== textOf(item)) changes.push(`${what} changed: ${textOf(previous)} → ${textOf(item)}`);
  }
  for (const [key, item] of old) if (!now.has(key)) changes.push(`${what} removed: ${textOf(item)}`);
  return changes;
}

function exampleText(example: Spec['examples'][number]): string {
  return `“${example.input}” → ${EXAMPLE_STATUS[example.status]}${example.status === 'corrected' ? ` (now “${example.correction}”)` : ''}`;
}

/**
 * Everything that differs between two versions of an intent, in words: the
 * goal, what it is given and gives, criteria, non-goals, constraints, data,
 * access, assumptions, examples (and how each was reviewed), budget and
 * autonomy.
 */
export function describeSpecChanges(before: Spec, after: Spec): string[] {
  return [
    ...(before.goal === after.goal ? [] : [`Goal changed: ${before.goal} → ${after.goal}`]),
    ...keyedChanges('User', before.users, after.users, (user) => user.role, (user) => `${user.role}: ${user.need}`),
    ...keyedChanges('Input', before.inputs, after.inputs, (channel) => channel.name, (channel) => `${channel.name}: ${channel.description}`),
    ...keyedChanges('Output', before.outputs, after.outputs, (channel) => channel.name, (channel) => `${channel.name}: ${channel.description}`),
    ...keyedChanges('Criterion', before.criteria, after.criteria, (criterion) => criterion.id, criterionText),
    ...listChanges('Non-goal', before.nonGoals, after.nonGoals),
    ...listChanges('Constraint', before.constraints, after.constraints),
    ...listChanges('Required data', before.requiredData, after.requiredData),
    ...keyedChanges('Access', before.permissions, after.permissions, (permission) => `${permission.resource}:${permission.access}`, (permission) => `${ACCESS_LABEL[permission.access]} ${permission.resource}`),
    ...keyedChanges('Assumption', before.assumptions, after.assumptions, (assumption) => assumption.id, (assumption) => `${assumption.statement} (${assumption.status})`),
    ...keyedChanges('Example', before.examples, after.examples, (example) => example.id, exampleText),
    ...(before.budget.maxCostUsdPerRun === after.budget.maxCostUsdPerRun ? [] : [`Budget per run changed: $${before.budget.maxCostUsdPerRun} → $${after.budget.maxCostUsdPerRun}`]),
    ...(before.autonomy === after.autonomy ? [] : [`Autonomy changed: ${before.autonomy} → ${after.autonomy}`]),
  ];
}

/**
 * The intent inspector: every version of the intent, newest first, with
 * why it was made, what changed from the one before, and the whole of it,
 * the confirmed one marked: exactly what the agent is built and tested
 * against.
 */
export function IntentHistory({ intentId, confirmedSeq, headSeq }: { intentId: string; confirmedSeq: number | null; headSeq: number }) {
  // Keyed with the head so a new version is fetched as soon as the intent changes.
  const versions = useQuery({ queryKey: ['intents', 'versions', intentId, headSeq], queryFn: () => intentApi.versions(intentId) });
  if (versions.isError) return <QueryError message={versions.error} onRetry={() => void versions.refetch()} />;
  if (!versions.data) return <p className="text-sm text-text-muted" role="status">Loading versions…</p>;
  const all = versions.data;
  return (
    <ol className="space-y-3 text-sm" aria-label="Versions">
      {[...all].reverse().map((version) => {
        const previous = all.find((item) => item.seq === version.seq - 1);
        const changes = previous ? describeSpecChanges(previous.spec, version.spec) : [];
        const confirmed = version.seq === confirmedSeq;
        return (
          <li key={version.seq} aria-label={`Version ${version.seq}`} className={`space-y-2 rounded-lg border p-3 ${confirmed ? 'border-success/60' : 'border-border-subtle'}`}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-text-strong">Intent version {version.seq}</span>
              {confirmed ? <StatusPill kind="active" label="Confirmed version" /> : null}
              <span className="text-text-muted">{CAUSE_LABEL[version.cause]}, {new Date(version.createdAt).toLocaleString()}</span>
            </div>
            {previous ? (
              changes.length === 0 ? <p className="text-text-muted">The spec did not change; only the restatement or questions did.</p> : (
                <ul className="list-disc space-y-0.5 pl-5" aria-label={`What changed in version ${version.seq}`}>
                  {changes.map((change, index) => <li key={`${index}:${change}`}>{change}</li>)}
                </ul>
              )
            ) : <p className="text-text-muted">The first draft.</p>}
            <details>
              <summary className="cursor-pointer text-xs text-text-muted">The whole of version {version.seq}</summary>
              <VersionSpec version={version} />
            </details>
          </li>
        );
      })}
    </ol>
  );
}

function VersionSpec({ version }: { version: IntentVersionView }) {
  const { spec } = version;
  const section = (title: string, items: string[]) => (items.length === 0 ? null : (
    <div>
      <h4 className="text-xs font-medium text-text-strong">{title}</h4>
      <ul className="list-disc space-y-0.5 pl-5">{items.map((item, index) => <li key={`${index}:${item}`}>{item}</li>)}</ul>
    </div>
  ));
  return (
    <div className="mt-2 space-y-2 text-xs">
      <p><span className="font-medium text-text-strong">Goal:</span> {spec.goal}</p>
      <p className="text-text-muted">{version.restatement}</p>
      {section('Users', spec.users.map((user) => `${user.role}: ${user.need}`))}
      {section('Given', spec.inputs.map((channel) => `${channel.name}: ${channel.description}${channel.format ? ` (${channel.format})` : ''}`))}
      {section('Gives', spec.outputs.map((channel) => `${channel.name}: ${channel.description}${channel.format ? ` (${channel.format})` : ''}`))}
      {section('Acceptance criteria', spec.criteria.map(criterionText))}
      {section('It will not', spec.nonGoals)}
      {section('Constraints', spec.constraints)}
      {section('Data it needs', spec.requiredData)}
      {section('Access it asks for', spec.permissions.map((permission) => `${ACCESS_LABEL[permission.access]} ${permission.resource}: ${permission.reason}`))}
      {section('Assumptions', spec.assumptions.map((assumption) => `${assumption.statement} (${assumption.status})`))}
      {section('Examples', spec.examples.map((example) => `${example.kind}: “${example.input}” → “${example.status === 'corrected' ? example.correction : example.expectedOutput}” (${EXAMPLE_STATUS[example.status]})`))}
      <p><span className="font-medium text-text-strong">Budget:</span> ${spec.budget.maxCostUsdPerRun} per run{spec.budget.maxLatencyMs ? `, ${spec.budget.maxLatencyMs} ms at most` : ''} · <span className="font-medium text-text-strong">Autonomy:</span> {spec.autonomy}</p>
    </div>
  );
}
