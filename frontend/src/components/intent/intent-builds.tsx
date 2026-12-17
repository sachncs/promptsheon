'use client';

import * as React from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { GRANT_DATA_CLASSES, intentApi, projectApi, type GrantDataClass, type GrantTerms, type IntentBuildView } from '@/lib/api';
import { getErrorMessage } from '@/lib/errors';
import { blankSettings, builtSettingText, quotedList, settingValuesOf, type DeclaredSetting } from '@/lib/intent-settings';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { QueryError } from '@/components/brand/query-error';
import { ThemedSelect } from '@/components/brand/themed-select';

const GRANT_LABEL = { pending: 'Waiting for a decision', granted: 'Granted', denied: 'Denied' } as const;
/** How long a grant may be given for, in days; the server caps a grant at a year. */
const GRANT_DAYS = ['7', '30', '90', '365'] as const;
/** How many calls a grant may allow; the server caps a grant at a million. */
const GRANT_CALLS = ['100', '1000', '10000', '100000'] as const;
const DATA_LABEL: Record<GrantDataClass, string> = {
  public: 'public data only',
  internal: 'up to internal data',
  confidential: 'up to confidential data',
  restricted: 'any data, restricted included',
};

/** What a decided grant means now: until when it lasts and how much of it is left, or that it has lapsed. */
function grantStatus(grant: IntentBuildView['grants'][number], now: number): string {
  if (grant.status !== 'granted' || grant.expiresAt === null) return GRANT_LABEL[grant.status];
  const expires = new Date(grant.expiresAt);
  if (expires.getTime() <= now) return `Expired ${expires.toLocaleDateString()}: grant it again to restore access`;
  if (grant.maxCalls !== null && grant.callsUsed >= grant.maxCalls) return `All ${grant.maxCalls} calls used: grant it again to restore access`;
  const calls = grant.maxCalls === null ? '' : `, ${grant.callsUsed} of ${grant.maxCalls} calls used`;
  const data = grant.dataCeiling === null ? '' : `, ${DATA_LABEL[grant.dataCeiling]}`;
  return `Granted until ${expires.toLocaleDateString()}${calls}${data}`;
}

/**
 * What was built from an intent and building it again: each build names the
 * intent version it came from and is flagged once a later version is
 * confirmed, with the settings it was built with, the access it asked for
 * and the releases made from it. Building asks for the settings the plan
 * declares; they are fixed for the version built.
 */
export function IntentBuilds({ intentId, workspaceId, confirmedSeq, canBuild, settings }: {
  intentId: string;
  workspaceId: string;
  confirmedSeq: number;
  /** Whether the confirmed version has a current plan to build. */
  canBuild: boolean;
  /** The settings the current plan declares, asked for when building. */
  settings: readonly DeclaredSetting[];
}) {
  const qc = useQueryClient();
  const key = ['intents', 'builds', intentId];
  const builds = useQuery({ queryKey: key, queryFn: () => intentApi.builds(intentId) });
  const projects = useQuery({ queryKey: ['projects', 'intent', workspaceId], queryFn: () => projectApi.list(workspaceId).then((r) => r.data) });
  const [projectId, setProjectId] = React.useState('');
  const [name, setName] = React.useState('');
  const [typed, setTyped] = React.useState<Record<string, string>>({});
  const blank = blankSettings(settings, typed);
  const chosenProject = projectId || projects.data?.[0]?.id || '';

  const build = useMutation({
    mutationFn: () => intentApi.build(intentId, {
      seq: confirmedSeq,
      projectId: chosenProject,
      capabilityName: name.trim(),
      ...(settings.length > 0 ? { settings: settingValuesOf(settings, typed) } : {}),
    }),
    onSuccess: () => {
      setName('');
      setTyped({});
      void qc.invalidateQueries({ queryKey: key });
    },
  });
  const decide = useMutation({
    mutationFn: ({ grantId, decision, terms }: { grantId: string; decision: 'granted' | 'denied'; terms: GrantTerms }) => intentApi.decideGrant(intentId, grantId, decision, terms),
    onSuccess: (updated) => qc.setQueryData(key, updated),
  });
  const failure = build.error ?? decide.error;

  return (
    <div className="space-y-4 text-sm">
      {failure ? <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-destructive">{getErrorMessage(failure)}</p> : null}
      {builds.isError ? <QueryError message={builds.error} onRetry={() => void builds.refetch()} /> : null}
      {builds.data?.length === 0 ? <p className="text-text-muted">Nothing has been built from this intent yet.</p> : null}
      <ul className="space-y-3">
        {builds.data?.map((item) => <BuildItem key={item.id} build={item} pending={decide.isPending} onDecide={(grantId, decision, terms) => decide.mutate({ grantId, decision, terms })} />)}
      </ul>

      {canBuild ? (
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            build.mutate();
          }}
        >
          {settings.length > 0 ? (
            <fieldset className="basis-full space-y-2">
              <legend className="font-medium text-text-strong">Settings for this version</legend>
              <p className="text-text-muted">The agent reads these on every run. They are fixed for the version you build; to change one, build a new version.</p>
              {settings.map((setting) => (
                <label key={setting.key} className="block max-w-xl space-y-1">
                  <span className="block text-xs text-text-muted">{setting.name}{setting.secret ? ' (kept secret in the vault)' : ''}</span>
                  <Input
                    type={setting.secret ? 'password' : 'text'}
                    autoComplete="off"
                    value={typed[setting.key] ?? ''}
                    maxLength={2000}
                    onChange={(event) => setTyped((current) => ({ ...current, [setting.key]: event.target.value }))}
                  />
                </label>
              ))}
              {blank.length > 0 ? (
                <p role="status" className="text-warning">Without {quotedList(blank)}, every run of this version will be refused until a new version sets {blank.length === 1 ? 'it' : 'them'}.</p>
              ) : null}
            </fieldset>
          ) : null}
          <div className="space-y-1">
            <span className="block text-xs text-text-muted">Project</span>
            <ThemedSelect
              ariaLabel="Project"
              value={chosenProject}
              onValueChange={setProjectId}
              options={(projects.data ?? []).map((project) => ({ value: project.id, label: project.name }))}
              placeholder={projects.isLoading ? 'Loading projects…' : 'No projects in this workspace'}
            />
          </div>
          <label className="space-y-1">
            <span className="block text-xs text-text-muted">New capability name</span>
            <Input value={name} maxLength={200} onChange={(event) => setName(event.target.value)} />
          </label>
          <Button type="submit" disabled={build.isPending || !chosenProject || !name.trim()}>
            {build.isPending ? 'Building…' : `Build version ${confirmedSeq}`}
          </Button>
        </form>
      ) : null}
    </div>
  );
}

function BuildItem({ build, pending, onDecide }: { build: IntentBuildView; pending: boolean; onDecide: (grantId: string, decision: 'granted' | 'denied', terms: GrantTerms) => void }) {
  const [days, setDays] = React.useState<string>('30');
  const [calls, setCalls] = React.useState<string>('1000');
  const [dataCeiling, setDataCeiling] = React.useState<GrantDataClass>('internal');
  const terms: GrantTerms = { expiresInDays: Number(days), maxCalls: Number(calls), dataCeiling };
  const now = Date.now();
  return (
    <li aria-label={`Build of version ${build.seq}`} className="space-y-2 rounded-lg border border-border-subtle p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Link href={`/app/editor/${build.manifestHash}`} className="font-medium text-text-strong hover:underline">Capability version {build.version}</Link>
        <span className="text-text-muted">from intent version {build.seq}</span>
        {build.current ? null : <span className="rounded bg-warning/10 px-2 py-0.5 text-xs text-warning">Out of date: rebuild from the confirmed version</span>}
      </div>
      {build.settings.length > 0 ? (
        <dl aria-label={`Settings of capability version ${build.version}`} className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          {build.settings.map((setting) => (
            <React.Fragment key={setting.key}>
              <dt className="text-text-muted">{setting.name}</dt>
              <dd className={setting.set ? 'break-all font-mono text-xs' : 'text-warning'}>{builtSettingText(setting)}</dd>
            </React.Fragment>
          ))}
        </dl>
      ) : null}
      {build.releases.length > 0 ? (
        <p className="flex flex-wrap gap-x-3 text-text-muted">
          Released to
          {build.releases.map((release) => (
            <Link key={release.id} href={`/app/releases/${encodeURIComponent(release.id)}`} className="text-brand hover:underline">{release.environment} ({release.status.replace('_', ' ')})</Link>
          ))}
        </p>
      ) : null}
      {build.grants.length > 0 ? (
        <ul className="space-y-1">
          {build.grants.map((grant) => (
            <li key={grant.id} className="flex flex-wrap items-center gap-2">
              <span><span className="font-mono">{grant.access}</span> {grant.resource}</span>
              <span className="text-text-muted">
                {grantStatus(grant, now)}
                {grant.decidedAt ? ` · decided ${new Date(grant.decidedAt).toLocaleDateString()}` : ''}
              </span>
              {grant.status === 'pending' ? (
                <>
                  <ThemedSelect
                    ariaLabel={`How long to grant ${grant.resource}`}
                    value={days}
                    onValueChange={setDays}
                    options={GRANT_DAYS.map((value) => ({ value, label: `for ${value} days` }))}
                  />
                  <ThemedSelect
                    ariaLabel={`How many calls to grant ${grant.resource}`}
                    value={calls}
                    onValueChange={setCalls}
                    options={GRANT_CALLS.map((value) => ({ value, label: `${Number(value).toLocaleString()} calls` }))}
                  />
                  <ThemedSelect
                    ariaLabel={`What data ${grant.resource} may touch`}
                    value={dataCeiling}
                    onValueChange={(value) => setDataCeiling(GRANT_DATA_CLASSES.find((dataClass) => dataClass === value) ?? 'internal')}
                    options={GRANT_DATA_CLASSES.map((value) => ({ value, label: DATA_LABEL[value] }))}
                  />
                  <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => onDecide(grant.id, 'granted', terms)}>Grant</Button>
                  <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => onDecide(grant.id, 'denied', terms)}>Deny</Button>
                </>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}
