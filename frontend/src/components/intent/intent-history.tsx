'use client';

import { useQuery } from '@tanstack/react-query';
import { intentApi, type IntentVersionView } from '@/lib/api';
import { QueryError } from '@/components/brand/query-error';
import { StatusPill } from '@/components/brand/status-pill';
import { ACCESS_LABEL, EXAMPLE_STATUS, criterionText, describeSpecChanges } from '@/lib/intent-changes';

const CAUSE_LABEL: Record<IntentVersionView['cause'], string> = {
  elicited: 'Drafted from the request',
  answered: 'Questions answered',
  'example-reviewed': 'An example was reviewed',
};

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
                  {changes.map((change, index) => (
                    <li key={`${index}:${change.summary}`}>
                      {change.detail === undefined ? change.summary : (
                        <details>
                          <summary className="cursor-pointer">{change.summary}</summary>
                          <pre tabIndex={0} className="mt-1 max-h-60 overflow-auto rounded bg-surface-2 p-2 font-mono text-xs whitespace-pre-wrap break-words">{change.detail}</pre>
                        </details>
                      )}
                    </li>
                  ))}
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
