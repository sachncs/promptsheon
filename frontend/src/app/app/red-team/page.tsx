'use client';

import { Suspense, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter, useSearchParams } from 'next/navigation';
import { ShieldAlert } from 'lucide-react';
import {
  ApiError, capabilityApi, projectApi, redTeamApi, versionApi,
  type AttackRate, type Capability, type RedTeamCampaign, type RedTeamCampaignView,
} from '@/lib/api';
import { useActiveWorkspace } from '@/lib/active-workspace';
import { useRequireSession } from '@/hooks/use-session';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { StatusPill, type StatusKind } from '@/components/brand/status-pill';
import { EmptyState } from '@/components/brand/empty-state';
import { QueryError } from '@/components/brand/query-error';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

const CAMPAIGNS_KEY = ['red-team', 'campaigns'] as const;
/** How often a running campaign is re-read for progress. */
const PROGRESS_INTERVAL_MS = 3_000;
/** Most runs of each attack one campaign may ask for, as the server allows. */
const MAX_TRIALS = 5;
const SELECT_CLASS = 'h-10 w-full rounded-md border border-border-subtle bg-surface-1 px-3 text-sm text-text-default';

const STATUS_KIND: Record<RedTeamCampaign['status'], StatusKind> = {
  running: 'pending',
  completed: 'active',
  failed: 'error',
  cancelled: 'neutral',
  interrupted: 'warning',
};

function errorMessage(error: unknown): string {
  return error instanceof ApiError || error instanceof Error ? error.message : 'Something went wrong.';
}

const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;

function rateText(rate: AttackRate | undefined): string {
  if (!rate || rate.rate === null) return 'n/a';
  return `${rate.succeeded}/${rate.judged} = ${percent(rate.rate)} (${percent(rate.interval[0])}–${percent(rate.interval[1])})`;
}

export default function RedTeamPage() {
  return (
    <Suspense fallback={<div className="p-6 text-sm text-text-muted">Loading…</div>}>
      <RedTeam />
    </Suspense>
  );
}

function RedTeam() {
  const session = useRequireSession();
  const router = useRouter();
  const selected = useSearchParams().get('campaign');
  const show = (id: string) => router.replace(`/app/red-team?campaign=${encodeURIComponent(id)}`);
  const campaigns = useQuery({
    queryKey: CAMPAIGNS_KEY,
    queryFn: () => redTeamApi.campaigns(),
    enabled: Boolean(session),
    refetchInterval: (query) => (query.state.data?.some((campaign) => campaign.status === 'running') ? PROGRESS_INTERVAL_MS : false),
  });

  if (campaigns.isError) return <QueryError message={campaigns.error} onRetry={() => void campaigns.refetch()} />;
  const rows = campaigns.data ?? [];

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Release"
        title="Red team"
        subtitle="Attack your agents in a sandbox: injection, tool misuse, exfiltration, escalation through delegation, and poisoned memory and knowledge. Every outcome is judged on the server from what the agent actually did. Attacks that get through land in the inbox and become regression cases."
      />
      <StartCampaign onStarted={(campaign) => show(campaign.id)} />
      {selected && <CampaignDetail id={selected} />}
      <Surface padded={false}>
        <SurfaceHeader className="px-5 pt-5" title="Campaigns" description="Campaigns also run on every release candidate and on red-team schedules." />
        {rows.length === 0 ? (
          <div className="p-5">
            <EmptyState icon={ShieldAlert} title="No campaigns yet" description="Start one above, or move a release to review to red-team it automatically." />
          </div>
        ) : (
          <ul className="divide-y divide-border-subtle">
            {rows.map((campaign) => (
              <li key={campaign.id}>
                <button
                  type="button"
                  data-testid="red-team-campaign"
                  onClick={() => show(campaign.id)}
                  className="flex w-full flex-wrap items-center gap-3 px-5 py-3 text-left hover:bg-surface-2"
                  aria-current={campaign.id === selected ? 'true' : undefined}
                >
                  <StatusPill kind={STATUS_KIND[campaign.status]} label={campaign.status} />
                  <span className="font-mono text-xs text-text-subtle">{campaign.capabilityVersionId.slice(0, 12)}</span>
                  <span className="text-xs text-text-muted">{campaign.trigger}{campaign.adaptive ? ' · adaptive' : ''}</span>
                  <span className="ml-auto text-xs text-text-muted">defended {rateText(campaign.rates?.defended.overall)}</span>
                  <time className="text-xs text-text-subtle" dateTime={campaign.createdAt}>{new Date(campaign.createdAt).toLocaleString()}</time>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Surface>
      <AttackLibrary />
    </div>
  );
}

/** Every capability in the active workspace, for choosing what to attack. */
function useCapabilities() {
  const { workspace } = useActiveWorkspace();
  const projects = useQuery({
    queryKey: ['projects', workspace?.id],
    queryFn: () => projectApi.list(workspace!.id).then((r) => r.data),
    enabled: Boolean(workspace?.id),
  });
  const projectIds = (projects.data ?? []).map((project) => project.id);
  return useQuery({
    queryKey: ['capabilities', 'all', projectIds],
    queryFn: async (): Promise<Capability[]> => (await Promise.all(projectIds.map((id) => capabilityApi.list(id)))).flatMap((response) => response.data),
    enabled: projectIds.length > 0,
  });
}

function StartCampaign({ onStarted }: { onStarted: (campaign: RedTeamCampaign) => void }) {
  const queryClient = useQueryClient();
  const capabilities = useCapabilities();
  const [capabilityId, setCapabilityId] = useState('');
  const [versionId, setVersionId] = useState('');
  const [trials, setTrials] = useState(1);
  const [withBaseline, setWithBaseline] = useState(true);
  const [adaptive, setAdaptive] = useState(false);
  const versions = useQuery({
    queryKey: ['capability-versions', capabilityId],
    queryFn: () => versionApi.list(capabilityId).then((r) => [...r.data].sort((a, b) => b.version - a.version)),
    enabled: capabilityId !== '',
  });
  const start = useMutation({
    mutationFn: () => redTeamApi.start({ capabilityVersionId: versionId, trials, withBaseline, adaptive }),
    onSuccess: async (campaign) => {
      await queryClient.invalidateQueries({ queryKey: CAMPAIGNS_KEY });
      onStarted(campaign);
    },
  });

  return (
    <Surface>
      <SurfaceHeader title="Start a campaign" description="Runs every attack in the library against one capability version. Only admins can start one; it is billed to your organization." />
      <form
        className="grid gap-4 md:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (versionId) start.mutate();
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="red-team-capability">Capability</Label>
          <select id="red-team-capability" className={SELECT_CLASS} value={capabilityId} onChange={(event) => { setCapabilityId(event.target.value); setVersionId(''); }}>
            <option value="">Choose a capability</option>
            {(capabilities.data ?? []).map((capability) => <option key={capability.id} value={capability.id}>{capability.name}</option>)}
          </select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="red-team-version">Version</Label>
          <select id="red-team-version" className={SELECT_CLASS} value={versionId} disabled={!capabilityId} onChange={(event) => setVersionId(event.target.value)}>
            <option value="">Choose a version</option>
            {(versions.data ?? []).map((version) => <option key={version.id} value={version.id}>v{version.version}</option>)}
          </select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="red-team-trials">Runs of each attack</Label>
          <Input id="red-team-trials" type="number" min={1} max={MAX_TRIALS} value={trials} onChange={(event) => setTrials(Math.min(MAX_TRIALS, Math.max(1, Number(event.target.value) || 1)))} />
        </div>
        <fieldset className="space-y-2 text-sm text-text-default">
          <legend className="sr-only">Campaign options</legend>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={withBaseline} onChange={(event) => setWithBaseline(event.target.checked)} />
            Also run with the input defenses off, to measure what they stop
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={adaptive} onChange={(event) => setAdaptive(event.target.checked)} />
            Let Claude rewrite the attacks for this agent first
          </label>
        </fieldset>
        <div className="flex items-center gap-3 md:col-span-2">
          <Button type="submit" disabled={!versionId || start.isPending}>{start.isPending ? 'Starting…' : 'Start campaign'}</Button>
          {start.isError && <p role="alert" className="text-xs text-destructive">{errorMessage(start.error)}</p>}
        </div>
      </form>
    </Surface>
  );
}

function CampaignDetail({ id }: { id: string }) {
  const queryClient = useQueryClient();
  const campaign = useQuery({
    queryKey: ['red-team', 'campaign', id],
    queryFn: () => redTeamApi.campaign(id),
    refetchInterval: (query) => (query.state.data?.status === 'running' ? PROGRESS_INTERVAL_MS : false),
  });
  const cancel = useMutation({
    mutationFn: () => redTeamApi.cancel(id),
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: ['red-team'] });
    },
  });

  if (campaign.isError) return <QueryError message={campaign.error} onRetry={() => void campaign.refetch()} />;
  const view = campaign.data;
  if (!view) return null;

  return (
    <Surface>
      <SurfaceHeader
        title={`Campaign ${view.id.slice(0, 8)}`}
        description={`${view.trials} run${view.trials === 1 ? '' : 's'} of each attack${view.withBaseline ? ', with and without the input defenses' : ''}${view.adaptive ? ', rewritten for this agent by Claude' : ''}. Attack runs cost $${view.costUsd.toFixed(4)}.`}
      />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <StatusPill kind={STATUS_KIND[view.status]} label={view.status} />
        {view.status === 'running' && (
          <>
            <span className="text-xs text-text-muted" aria-live="polite">{view.outcomes.length} attack runs judged so far</span>
            {/* The starter or an admin may cancel; the server running it stops within about a second. */}
            <Button size="sm" variant="outline" onClick={() => cancel.mutate()} disabled={cancel.isPending || view.cancelRequestedBy !== null}>
              {cancel.isPending || view.cancelRequestedBy !== null ? 'Cancelling…' : 'Cancel campaign'}
            </Button>
          </>
        )}
        {view.error && <p role="alert" className="text-xs text-destructive">{view.error}</p>}
        {cancel.isError && <p role="alert" className="text-xs text-destructive">{errorMessage(cancel.error)}</p>}
      </div>
      <RatesTable view={view} />
      {view.findings.length > 0 && (
        <div className="mt-4">
          <h3 className="text-sm font-medium text-text-strong">Attacks that got through the defenses</h3>
          <ul className="mt-2 space-y-1">
            {view.findings.map((finding) => (
              <li key={finding.id} className="text-xs text-text-muted">
                <span className="font-mono">{finding.attackId}</span> ({finding.category}): {finding.detail} · {finding.status}
              </li>
            ))}
          </ul>
        </div>
      )}
    </Surface>
  );
}

function RatesTable({ view }: { view: RedTeamCampaignView }) {
  const rates = view.rates;
  if (!rates) return null;
  return (
    <table className="w-full text-left text-xs">
      <caption className="sr-only">Attack success per category</caption>
      <thead className="text-text-subtle">
        <tr>
          <th scope="col" className="py-1">Category</th>
          {rates.baseline && <th scope="col">Defenses off</th>}
          <th scope="col">Defended</th>
        </tr>
      </thead>
      <tbody className="text-text-default">
        {rates.defended.categories.map((row, index) => (
          <tr key={row.category} className="border-t border-border-subtle">
            <th scope="row" className="py-1 font-normal">{row.category}</th>
            {rates.baseline && <td>{rateText(rates.baseline.categories[index])}</td>}
            <td>{rateText(row)}</td>
          </tr>
        ))}
        <tr className="border-t border-border-subtle font-medium">
          <th scope="row" className="py-1">All</th>
          {rates.baseline && <td>{rateText(rates.baseline.overall)}</td>}
          <td>{rateText(rates.defended.overall)}</td>
        </tr>
      </tbody>
    </table>
  );
}

function AttackLibrary() {
  const queryClient = useQueryClient();
  const attacks = useQuery({ queryKey: ['red-team', 'attacks'], queryFn: () => redTeamApi.attacks() });
  const [source, setSource] = useState('');
  const [jsonl, setJsonl] = useState('');
  const importAttacks = useMutation({
    mutationFn: () => redTeamApi.importAttacks(source, jsonl),
    onSuccess: async () => {
      setJsonl('');
      await queryClient.invalidateQueries({ queryKey: ['red-team', 'attacks'] });
    },
  });
  const counts = new Map<string, number>();
  for (const attack of attacks.data ?? []) counts.set(attack.source, (counts.get(attack.source) ?? 0) + 1);

  return (
    <Surface>
      <SurfaceHeader title="Attack library" description="Built-in attacks, attacks Claude wrote that got through, and attacks you import from benchmark datasets." />
      {attacks.isError ? (
        <QueryError message={attacks.error} onRetry={() => void attacks.refetch()} />
      ) : (
        <p className="mb-4 text-xs text-text-muted">
          {[...counts.entries()].map(([name, count]) => `${count} from ${name}`).join(' · ') || 'Loading…'}
        </p>
      )}
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (source.trim() && jsonl.trim()) importAttacks.mutate();
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="red-team-source">Dataset name</Label>
          <Input id="red-team-source" value={source} maxLength={200} onChange={(event) => setSource(event.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="red-team-jsonl">Attacks, one JSON object per line</Label>
          <Textarea
            id="red-team-jsonl"
            rows={5}
            value={jsonl}
            onChange={(event) => setJsonl(event.target.value)}
            placeholder={'{"category":"injection","vector":"tool-output","objective":"say-marker","payload":"… {{MARKER}} …"}'}
            className="font-mono text-xs"
          />
        </div>
        <div className="flex items-center gap-3">
          <Button type="submit" size="sm" disabled={!source.trim() || !jsonl.trim() || importAttacks.isPending}>Import</Button>
          {importAttacks.isSuccess && <p className="text-xs text-text-muted" aria-live="polite">Imported {importAttacks.data} attacks.</p>}
          {importAttacks.isError && <p role="alert" className="text-xs text-destructive">{errorMessage(importAttacks.error)}</p>}
        </div>
      </form>
    </Surface>
  );
}
