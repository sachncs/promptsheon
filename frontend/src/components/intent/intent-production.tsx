'use client';

import Link from 'next/link';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { autonomyApi, executionApi, intentApi, releaseApi, type IntentBuildView } from '@/lib/api';
import { formatUsd } from '@/lib/utils';
import { QueryError } from '@/components/brand/query-error';
import { StatusPill, statusKindOf } from '@/components/brand/status-pill';
import { NewReleaseDialog } from '@/components/brand/new-release-dialog';
import { currentBuildOf } from '@/components/intent/intent-journey';

/** Most recent runs listed for a build. */
const RECENT_RUNS = 5;
/** Most recent decisions about the capability listed. */
const RECENT_DECISIONS = 10;

const ACTOR_LABEL = { person: 'A person', platform: 'The platform' } as const;

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/**
 * What became of the confirmed build once built: the releases made from it,
 * with their canary share, and a way to release it; the runs recorded for
 * it; and what the observer and the platform decided about its capability.
 * Everything comes from recorded data; where there is none, it says so.
 */
export function IntentProduction({ intentId, confirmedSeq }: { intentId: string; confirmedSeq: number }) {
  const builds = useQuery({ queryKey: ['intents', 'builds', intentId], queryFn: () => intentApi.builds(intentId) });
  if (builds.isError) return <QueryError message={builds.error} onRetry={() => void builds.refetch()} />;
  if (builds.isLoading) return <p className="text-sm text-text-muted" role="status">Loading…</p>;
  const build = currentBuildOf(builds.data, confirmedSeq);
  if (!build) return <p className="text-sm text-text-muted">Build version {confirmedSeq} first: there is nothing to release or observe yet.</p>;
  return <BuildInProduction intentId={intentId} build={build} />;
}

// Each section is named with aria-label rather than aria-labelledby: Firefox's
// content process crashes when axe inspects a <section> named by aria-labelledby.
function BuildInProduction({ intentId, build }: { intentId: string; build: IntentBuildView }) {
  const qc = useQueryClient();
  const releases = useQuery({ queryKey: ['releases', 'capability', build.capabilityId], queryFn: () => releaseApi.list(build.capabilityId).then((r) => r.data) });
  const runs = useQuery({ queryKey: ['executions', 'version', build.capabilityVersionId], queryFn: () => executionApi.list(build.capabilityVersionId).then((r) => r.data) });
  const decisions = useQuery({
    queryKey: ['decisions', 'capability', build.capabilityId],
    queryFn: () => autonomyApi.decisions({ subjectKind: 'capability', subjectId: build.capabilityId, limit: RECENT_DECISIONS }),
  });
  const releaseIds = new Set(build.releases.map((release) => release.id));
  const ofBuild = releases.data?.filter((release) => releaseIds.has(release.id)) ?? [];
  const capabilityPath = `/app/capabilities/${encodeURIComponent(build.capabilityId)}`;

  return (
    <div className="space-y-5 text-sm">
      <section aria-label={`Releases of capability version ${build.version}`} className="space-y-2">
        <h3 className="font-medium text-text-strong">Releases of capability version {build.version}</h3>
        {releases.isError ? <QueryError message={releases.error} onRetry={() => void releases.refetch()} /> : null}
        {build.releases.length === 0 ? (
          <p className="text-text-muted">Not released. A release is drafted, reviewed and approved by two people other than its maker, then rolled out as a canary before it serves all traffic.</p>
        ) : (
          <ul className="space-y-1">
            {build.releases.map((summary) => {
              const release = ofBuild.find((item) => item.id === summary.id);
              return (
                <li key={summary.id} className="flex flex-wrap items-center gap-2">
                  <StatusPill kind={statusKindOf(summary.status === 'rolled_back' ? 'rolled-back' : summary.status)} label={summary.status.replace('_', ' ')} />
                  <Link href={`/app/releases/${encodeURIComponent(summary.id)}`} className="text-brand underline underline-offset-2">Release to {summary.environment}</Link>
                  {release && release.status === 'canary' ? <span className="text-text-muted">serving {release.canaryPercent}% of traffic</span> : null}
                  {release?.activatedAt ? <span className="text-text-muted">active since {formatDate(release.activatedAt)}</span> : null}
                </li>
              );
            })}
          </ul>
        )}
        <NewReleaseDialog
          capabilityId={build.capabilityId}
          capabilityVersion={build.version}
          triggerLabel={`Release capability version ${build.version}`}
          onCreated={() => void qc.invalidateQueries({ queryKey: ['intents', 'builds', intentId] })}
        />
      </section>

      <section aria-label="Runs" className="space-y-2">
        <h3 className="font-medium text-text-strong">Runs</h3>
        {runs.isError ? <QueryError message={runs.error} onRetry={() => void runs.refetch()} /> : null}
        {runs.data?.total === 0 ? <p className="text-text-muted">No run of this build has been recorded yet.</p> : null}
        {runs.data && runs.data.total > 0 ? (
          <>
            <p className="text-text-muted">
              {runs.data.total} run{runs.data.total === 1 ? '' : 's'} recorded, evaluations and tasks run from this page included. The most recent:
            </p>
            <ul className="space-y-1">
              {runs.data.items.slice(0, RECENT_RUNS).map((run) => (
                <li key={run.id} className="flex flex-wrap items-center gap-2">
                  <StatusPill kind={run.error ? 'error' : 'active'} label={run.error ? 'Failed' : 'Completed'} />
                  <Link href={`/app/executions/${encodeURIComponent(run.id)}`} className="text-brand underline underline-offset-2">{formatDate(run.timestamp)}</Link>
                  <span className="text-text-muted">{run.environment} · {formatUsd(run.costUsd)}</span>
                  <Link href={`/app/executions/${encodeURIComponent(run.id)}/context`} className="text-xs text-brand underline underline-offset-2">What it received</Link>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </section>

      <section aria-label="What the observer and the platform decided" className="space-y-2">
        <h3 className="font-medium text-text-strong">What the observer and the platform decided</h3>
        {decisions.isError ? <QueryError message={decisions.error} onRetry={() => void decisions.refetch()} /> : null}
        {decisions.data?.length === 0 ? <p className="text-text-muted">No decision about this capability has been recorded yet: the observer has not mined its failures, and nothing was released or rolled back on its own.</p> : null}
        {decisions.data && decisions.data.length > 0 ? (
          <ul className="space-y-1">
            {decisions.data.map((decision) => (
              <li key={decision.id}>
                <span className="font-mono text-xs">{decision.action}</span>{' '}
                <span className="text-text-muted">· {ACTOR_LABEL[decision.actorKind]}{decision.actorKind === 'platform' ? ` (${decision.actorId})` : ''}, {formatDate(decision.createdAt)}:</span>{' '}
                {decision.reason}
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <p className="flex flex-wrap gap-4 text-xs">
        <Link href={`${capabilityPath}/executions`} className="text-brand underline underline-offset-2">All runs of this capability</Link>
        <Link href={`${capabilityPath}/self-evolve`} className="text-brand underline underline-offset-2">Observer and self-evolution</Link>
        <Link href="/app/traces" className="text-brand underline underline-offset-2">Traces</Link>
        <Link href="/app/autonomy" className="text-brand underline underline-offset-2">Every decision</Link>
      </p>
    </div>
  );
}
