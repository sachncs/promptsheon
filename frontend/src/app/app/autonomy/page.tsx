'use client';

import { Suspense, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter, useSearchParams } from 'next/navigation';
import { ScrollText } from 'lucide-react';
import {
  AUTONOMY_LEVELS, autonomyApi, userApi,
  type AutonomyLevel, type AutonomySettings, type DecisionQuery, type DecisionRecord,
} from '@/lib/api';
import { getErrorMessage } from '@/lib/errors';
import { useRequireSession } from '@/hooks/use-session';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { StatusPill } from '@/components/brand/status-pill';
import { EmptyState } from '@/components/brand/empty-state';
import { QueryError } from '@/components/brand/query-error';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

const AUTONOMY_KEY = ['autonomy'] as const;
const SETTINGS_KEY = [...AUTONOMY_KEY, 'settings'] as const;
/** Most decisions one request returns, as the server allows. */
const MAX_DECISIONS = 200;
/** Most actions and dollars a day an organization may allow, as the server allows. */
const MAX_ACTIONS_PER_DAY = 1000;
const MAX_SPEND_USD_PER_DAY = 1000;
/** Longest halt or resume reason the server accepts. */
const MAX_REASON_LENGTH = 1000;
const ADMIN_ONLY = 'Only admins can change autonomy. You can read the settings and every decision.';

/** What each level lets the platform do on its own; each level includes everything below it. */
const LEVEL_INFO: Record<AutonomyLevel, { label: string; description: string }> = {
  observe: {
    label: 'Observe',
    description: 'Reads traces and evaluations, mines failures and reports them. Changes nothing.',
  },
  propose: {
    label: 'Propose',
    description: 'Also spends on evolving agents, adds regression cases mined from failures, and files proposals for a person to approve.',
  },
  'auto-canary': {
    label: 'Auto-canary',
    description: 'Also approves its own candidate that beat the agent on an independent evaluation and files it as a release; once people approve and sign that release, starts it as a 10% canary.',
  },
  'auto-promote': {
    label: 'Auto-promote',
    description: 'Also promotes a canary it started once it has held up against the active release for an hour, with no regression and no alert.',
  },
};

const usd = (value: number): string => `$${value.toFixed(value < 1 ? 4 : 2)}`;
const when = (iso: string): string => new Date(iso).toLocaleString();

export default function AutonomyPage() {
  return (
    <Suspense fallback={<div className="p-6 text-sm text-text-muted">Loading…</div>}>
      <Autonomy />
    </Suspense>
  );
}

/** Subject kinds the newest decisions are about, offered as filters. */
function subjectKindsOf(decisions: DecisionRecord[]): string[] {
  return [...new Set(decisions.map((decision) => decision.subjectKind))].sort();
}

function Autonomy() {
  const session = useRequireSession();
  const settings = useQuery({ queryKey: SETTINGS_KEY, queryFn: () => autonomyApi.settings(), enabled: Boolean(session) });
  const subjectKinds = useQuery({
    queryKey: [...AUTONOMY_KEY, 'subject-kinds'],
    queryFn: async () => subjectKindsOf(await autonomyApi.decisions({ limit: MAX_DECISIONS })),
    enabled: Boolean(session),
  });
  const me = useQuery({ queryKey: ['me'], queryFn: () => userApi.me().then((r) => r.data), enabled: Boolean(session) });
  const isAdmin = me.data?.role === 'admin';

  if (settings.isError) return <QueryError message={settings.error} onRetry={() => void settings.refetch()} />;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Release"
        title="Autonomy"
        subtitle="How far the platform may act on your agents on its own, the daily caps it stays within, and the kill switch that stops it. Every decision, by a person or by the platform, is recorded below with its evidence."
      />
      {settings.data ? (
        <>
          <KillSwitch settings={settings.data} checkedAt={settings.dataUpdatedAt} isAdmin={isAdmin} />
          <LevelAndCaps settings={settings.data} isAdmin={isAdmin} />
        </>
      ) : (
        <p className="text-sm text-text-muted" role="status">Loading autonomy settings…</p>
      )}
      <Decisions subjectKinds={subjectKinds.data ?? []} />
    </div>
  );
}

/** Whether the server's settings, as last read at `checkedAt`, still hold the platform back after failures. */
function backoffText(settings: AutonomySettings, checkedAt: number): string | null {
  if (settings.backoffUntil === null) return null;
  const failures = `${settings.consecutiveFailures} failed autonomous action${settings.consecutiveFailures === 1 ? '' : 's'} in a row`;
  return Date.parse(settings.backoffUntil) > checkedAt
    ? `Backing off after ${failures}: the platform waits until ${when(settings.backoffUntil)} before acting again.`
    : `The backoff after ${failures} ended at ${when(settings.backoffUntil)}; the next failure doubles it.`;
}

function KillSwitch({ settings, checkedAt, isAdmin }: { settings: AutonomySettings; checkedAt: number; isAdmin: boolean }) {
  const queryClient = useQueryClient();
  const [reason, setReason] = useState('');
  const toggle = useMutation({
    mutationFn: () => (settings.halted ? autonomyApi.resume(reason.trim()) : autonomyApi.halt(reason.trim())),
    onSuccess: async (updated) => {
      setReason('');
      queryClient.setQueryData(SETTINGS_KEY, updated);
      await queryClient.invalidateQueries({ queryKey: AUTONOMY_KEY });
    },
  });
  const backoff = backoffText(settings, checkedAt);
  const action = settings.halted ? 'Resume' : 'Halt';

  return (
    <Surface className={settings.halted ? 'border-destructive/50' : undefined}>
      <SurfaceHeader
        title="Kill switch"
        description="Halting stops every action the platform would take on its own, at once, until an admin resumes it. Resuming also clears any backoff. People can still act."
      />
      <div className="mb-4 space-y-2" aria-live="polite">
        <div className="flex flex-wrap items-center gap-3">
          <StatusPill kind={settings.halted ? 'error' : 'active'} label={settings.halted ? 'Halted' : 'Running'} />
          {settings.halted && <span className="text-sm text-text-default">Reason: {settings.haltReason ?? 'not given'}</span>}
        </div>
        {backoff && (
          <p className="flex flex-wrap items-center gap-2 text-sm text-text-default">
            <StatusPill kind="warning" label="Backoff" />
            {backoff}
          </p>
        )}
        {settings.updatedAt && (
          <p className="text-xs text-text-muted">Last changed <time dateTime={settings.updatedAt}>{when(settings.updatedAt)}</time>{settings.updatedBy ? ` by ${settings.updatedBy}` : ''}.</p>
        )}
      </div>
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (reason.trim()) toggle.mutate();
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="autonomy-reason">Why {settings.halted ? 'resume' : 'halt'} (required, kept in the decision record)</Label>
          <Textarea
            id="autonomy-reason"
            rows={2}
            required
            maxLength={MAX_REASON_LENGTH}
            value={reason}
            disabled={!isAdmin}
            aria-describedby={isAdmin ? undefined : 'autonomy-admin-only'}
            onChange={(event) => setReason(event.target.value)}
          />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" variant={settings.halted ? 'default' : 'destructive'} disabled={!isAdmin || !reason.trim() || toggle.isPending}>
            {toggle.isPending ? `${action === 'Halt' ? 'Halting' : 'Resuming'}…` : `${action} autonomy`}
          </Button>
          {!isAdmin && <p id="autonomy-admin-only" className="text-xs text-text-muted">{ADMIN_ONLY}</p>}
          {toggle.isError && <p role="alert" className="text-xs text-destructive">{getErrorMessage(toggle.error)}</p>}
        </div>
      </form>
    </Surface>
  );
}

function LevelAndCaps({ settings, isAdmin }: { settings: AutonomySettings; isAdmin: boolean }) {
  const usage = settings.usage;
  const queryClient = useQueryClient();
  const [level, setLevel] = useState<AutonomyLevel>(settings.level);
  const [maxActions, setMaxActions] = useState(String(settings.maxActionsPerDay));
  const [maxSpend, setMaxSpend] = useState(String(settings.maxSpendUsdPerDay));
  const [countScheduled, setCountScheduled] = useState(settings.countScheduledWork);
  const [rotationNeedsAutoPromote, setRotationNeedsAutoPromote] = useState(settings.canaryRotationNeedsAutoPromote);
  const actions = Number(maxActions);
  const spend = Number(maxSpend);
  const valid = maxActions.trim() !== '' && Number.isInteger(actions) && actions >= 0 && actions <= MAX_ACTIONS_PER_DAY
    && maxSpend.trim() !== '' && Number.isFinite(spend) && spend >= 0 && spend <= MAX_SPEND_USD_PER_DAY;
  const changed = level !== settings.level || actions !== settings.maxActionsPerDay || spend !== settings.maxSpendUsdPerDay
    || countScheduled !== settings.countScheduledWork || rotationNeedsAutoPromote !== settings.canaryRotationNeedsAutoPromote;
  const configure = useMutation({
    mutationFn: () => autonomyApi.configure({ level, maxActionsPerDay: actions, maxSpendUsdPerDay: spend, countScheduledWork: countScheduled,
      canaryRotationNeedsAutoPromote: rotationNeedsAutoPromote,
    }),
    onSuccess: async (updated) => {
      queryClient.setQueryData(SETTINGS_KEY, updated);
      await queryClient.invalidateQueries({ queryKey: AUTONOMY_KEY });
    },
  });

  return (
    <Surface>
      <SurfaceHeader
        title="Level and daily caps"
        description="Each level includes everything the levels above it in this list allow. The caps count what the platform did over the last 24 hours; when either is reached it stops acting on its own until the window moves on. Rollbacks always run and always count."
      />
      <form
        className="space-y-5"
        onSubmit={(event) => {
          event.preventDefault();
          if (valid && changed) configure.mutate();
        }}
      >
        <fieldset className="space-y-2" disabled={!isAdmin} aria-describedby={isAdmin ? undefined : 'autonomy-levels-admin-only'}>
          <legend className="mb-2 text-sm font-medium text-text-strong">Autonomy level</legend>
          {AUTONOMY_LEVELS.map((value) => (
            <label
              key={value}
              className="flex cursor-pointer gap-3 rounded-lg border border-border-subtle p-3 has-[:checked]:border-brand has-[:checked]:bg-brand/5"
            >
              <input type="radio" name="autonomy-level" value={value} checked={level === value} onChange={() => setLevel(value)} className="mt-1" />
              <span>
                <span className="block text-sm font-medium text-text-strong">
                  {LEVEL_INFO[value].label}
                  {settings.level === value && <span className="ml-2 text-xs font-normal text-text-muted">(current)</span>}
                </span>
                <span className="block text-xs text-text-muted">{LEVEL_INFO[value].description}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="autonomy-max-actions">Most autonomous actions a day (0–{MAX_ACTIONS_PER_DAY})</Label>
            <Input
              id="autonomy-max-actions" type="number" inputMode="numeric" min={0} max={MAX_ACTIONS_PER_DAY} step={1}
              value={maxActions} disabled={!isAdmin} onChange={(event) => setMaxActions(event.target.value)}
              aria-describedby="autonomy-actions-usage"
            />
            <p id="autonomy-actions-usage" className="text-xs text-text-muted">
              {usage ? `Used in the last ${usage.windowHours} hours: ${usage.actions} of ${settings.maxActionsPerDay}.` : 'Reading usage…'}
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="autonomy-max-spend">Most the platform may spend on its own a day, in USD (0–{MAX_SPEND_USD_PER_DAY})</Label>
            <Input
              id="autonomy-max-spend" type="number" inputMode="decimal" min={0} max={MAX_SPEND_USD_PER_DAY} step="0.01"
              value={maxSpend} disabled={!isAdmin} onChange={(event) => setMaxSpend(event.target.value)}
              aria-describedby="autonomy-spend-usage"
            />
            <p id="autonomy-spend-usage" className="text-xs text-text-muted">
              {usage ? `Spent in the last ${usage.windowHours} hours: ${usd(usage.spentUsd)} of ${usd(settings.maxSpendUsdPerDay)}.` : 'Reading usage…'}
            </p>
          </div>
        </div>
        <label className="flex cursor-pointer gap-3 text-sm">
          <input
            type="checkbox" checked={countScheduled} disabled={!isAdmin} onChange={(event) => setCountScheduled(event.target.checked)}
            className="mt-1" aria-describedby="autonomy-scheduled-help"
          />
          <span>
            <span className="block font-medium text-text-strong">Count scheduled work toward the caps</span>
            <span id="autonomy-scheduled-help" className="block text-xs text-text-muted">
              Scheduled evaluations, red-team runs and retention sweeps run whatever the caps say. When counted, a heavy schedule can use up the budget the platform needs to act on its own.
            </span>
          </span>
        </label>
        <label className="flex cursor-pointer gap-3 text-sm">
          <input
            type="checkbox" checked={rotationNeedsAutoPromote} disabled={!isAdmin}
            onChange={(event) => setRotationNeedsAutoPromote(event.target.checked)}
            className="mt-1" aria-describedby="autonomy-rotation-help"
          />
          <span>
            <span className="block font-medium text-text-strong">Canary rotations need Auto-promote</span>
            <span id="autonomy-rotation-help" className="block text-xs text-text-muted">
              A rotation schedule raises a healthy canary&apos;s traffic step by step and promotes it at full traffic. Left off, the schedule is enough; turned on, a canary waits unless the autonomy level is Auto-promote.
            </span>
          </span>
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={!isAdmin || !valid || !changed || configure.isPending}>
            {configure.isPending ? 'Saving…' : 'Save level and caps'}
          </Button>
          {!isAdmin && <p id="autonomy-levels-admin-only" className="text-xs text-text-muted">{ADMIN_ONLY}</p>}
          {isAdmin && !valid && <p role="alert" className="text-xs text-destructive">Caps must be whole actions from 0 to {MAX_ACTIONS_PER_DAY} and dollars from 0 to {MAX_SPEND_USD_PER_DAY}.</p>}
          {configure.isSuccess && !changed && <p role="status" className="text-xs text-text-muted">Saved.</p>}
          {configure.isError && <p role="alert" className="text-xs text-destructive">{getErrorMessage(configure.error)}</p>}
        </div>
      </form>
    </Surface>
  );
}

function Decisions({ subjectKinds }: { subjectKinds: string[] }) {
  const router = useRouter();
  const params = useSearchParams();
  const subjectKind = params.get('subjectKind')?.trim() ?? '';
  const subjectId = params.get('subjectId')?.trim() ?? '';
  const [kindDraft, setKindDraft] = useState(subjectKind);
  const [idDraft, setIdDraft] = useState(subjectId);
  const query: DecisionQuery = {
    limit: MAX_DECISIONS,
    ...(subjectKind ? { subjectKind } : {}),
    ...(subjectId ? { subjectId } : {}),
  };
  const decisions = useQuery({ queryKey: [...AUTONOMY_KEY, 'decisions', subjectKind, subjectId], queryFn: () => autonomyApi.decisions(query) });
  const apply = (kind: string, id: string) => {
    const search = new URLSearchParams();
    if (kind.trim()) search.set('subjectKind', kind.trim());
    if (id.trim()) search.set('subjectId', id.trim());
    const suffix = search.toString();
    router.replace(suffix ? `/app/autonomy?${suffix}` : '/app/autonomy');
  };
  const rows = decisions.data ?? [];
  const filtered = Boolean(subjectKind || subjectId);

  return (
    <Surface padded={false}>
      <SurfaceHeader
        className="px-5 pt-5"
        title="Decisions"
        description={`Every decision about your agents, newest first: who made it, what it was about, why, and what it cost. Shows the newest ${MAX_DECISIONS}.`}
      />
      <form
        className="flex flex-wrap items-end gap-3 px-5 pb-4"
        aria-label="Filter decisions by subject"
        onSubmit={(event) => {
          event.preventDefault();
          apply(kindDraft, idDraft);
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="decision-subject-kind">Subject kind</Label>
          <Input id="decision-subject-kind" list="decision-subject-kinds" value={kindDraft} maxLength={100} placeholder="e.g. intent" onChange={(event) => setKindDraft(event.target.value)} />
          <datalist id="decision-subject-kinds">
            {subjectKinds.map((kind) => <option key={kind} value={kind} />)}
          </datalist>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="decision-subject-id">Subject id</Label>
          <Input id="decision-subject-id" value={idDraft} maxLength={200} onChange={(event) => setIdDraft(event.target.value)} />
        </div>
        <Button type="submit" size="sm">Filter</Button>
        {filtered && (
          <Button type="button" size="sm" variant="ghost" onClick={() => { setKindDraft(''); setIdDraft(''); apply('', ''); }}>Clear filter</Button>
        )}
      </form>
      {decisions.isError ? (
        <div className="px-5 pb-5"><QueryError message={decisions.error} onRetry={() => void decisions.refetch()} /></div>
      ) : decisions.isLoading ? (
        <p role="status" className="px-5 pb-5 text-sm text-text-muted">Loading decisions…</p>
      ) : rows.length === 0 ? (
        <div className="p-5">
          <EmptyState
            icon={ScrollText}
            title={filtered ? 'No decisions about this subject' : 'No decisions yet'}
            description="Changing the autonomy level, halting, delivering an outcome from an intent, and every action the platform takes on its own are recorded here."
          />
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <caption className="sr-only">Decisions{filtered ? ` about ${[subjectKind, subjectId].filter(Boolean).join(' ')}` : ''}, newest first</caption>
            <thead className="text-text-subtle">
              <tr>
                <th scope="col" className="px-5 py-2">When</th>
                <th scope="col" className="px-2 py-2">Who</th>
                <th scope="col" className="px-2 py-2">Action</th>
                <th scope="col" className="px-2 py-2">Subject</th>
                <th scope="col" className="px-2 py-2">Reason</th>
                <th scope="col" className="px-2 py-2 text-right">Cost</th>
                <th scope="col" className="px-5 py-2">Evidence</th>
              </tr>
            </thead>
            <tbody className="text-text-default">
              {rows.map((decision) => <DecisionRow key={decision.id} decision={decision} />)}
            </tbody>
          </table>
        </div>
      )}
    </Surface>
  );
}

function DecisionRow({ decision }: { decision: DecisionRecord }) {
  const hasEvidence = Object.keys(decision.evidence).length > 0;
  return (
    <tr className="border-t border-border-subtle align-top">
      <td className="px-5 py-2 whitespace-nowrap"><time dateTime={decision.createdAt}>{when(decision.createdAt)}</time></td>
      <td className="px-2 py-2">
        <StatusPill kind={decision.actorKind === 'platform' ? 'canary' : 'neutral'} label={decision.actorKind === 'platform' ? 'Platform' : 'Person'} />
        <span className="mt-1 block font-mono text-text-subtle">
          {decision.actorKind === 'platform' ? `at ${decision.autonomyLevel ?? 'unknown level'}` : decision.actorId}
        </span>
      </td>
      <td className="px-2 py-2 font-mono">{decision.action}</td>
      <td className="px-2 py-2">
        <span className="block">{decision.subjectKind}</span>
        <span className="block font-mono text-text-subtle">{decision.subjectId}</span>
      </td>
      <td className="max-w-md px-2 py-2">{decision.reason}</td>
      <td className="px-2 py-2 text-right whitespace-nowrap">{usd(decision.costUsd)}</td>
      <td className="px-5 py-2">
        {hasEvidence ? (
          <details>
            <summary className="cursor-pointer text-brand">Show evidence</summary>
            <pre tabIndex={0} className="mt-2 max-h-64 max-w-md overflow-auto rounded bg-surface-2 p-2 font-mono text-[11px]">{JSON.stringify(decision.evidence, null, 2)}</pre>
          </details>
        ) : (
          <span className="text-text-subtle">None</span>
        )}
      </td>
    </tr>
  );
}
