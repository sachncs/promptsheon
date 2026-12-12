'use client';

import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Bot } from 'lucide-react';
import { use, useEffect, useState } from 'react';
import { z } from 'zod';
import { useRequireSession } from '@/hooks/use-session';
import { agentSpecificationApi, ApiError, evidenceApi, executionJobApi, workspaceApi, type AgentSpecificationRecord, type EvidenceRecord, type ExecutionJob, type WorkspaceRow } from '@/lib/api';
import { AgentMemories } from '@/components/agent/agent-memories';
import { HashChip } from '@/components/brand/hash-chip';
import { PageHeader } from '@/components/brand/page-header';
import { QueryError } from '@/components/brand/query-error';
import { Surface } from '@/components/brand/surface';
import { StatusPill, statusKindOf } from '@/components/brand/status-pill';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

const SpecificationSummarySchema = z.object({ role: z.string().optional(), objective: z.string().optional() });

export default function AgentRevisionPage({ params, searchParams }: { params: Promise<{ hash: string }>; searchParams: Promise<{ workspace?: string | string[] }> }) {
  const session = useRequireSession();
  const { hash } = use(params);
  const query = use(searchParams);
  const requestedWorkspace = Array.isArray(query.workspace) ? query.workspace[0] : query.workspace;
  const workspaceQuery = requestedWorkspace && isUuid(requestedWorkspace) ? requestedWorkspace : undefined;
  const [inputJson, setInputJson] = useState('{\n  "input": ""\n}');
  const [inputError, setInputError] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const workspaces = useQuery<WorkspaceRow[]>({ queryKey: ['workspaces'], queryFn: () => workspaceApi.list(1, 100).then((response) => response.data), enabled: Boolean(session) });
  const workspaceId = workspaceQuery || workspaces.data?.[0]?.id;
  const revision = useQuery({ queryKey: ['agent-specification', workspaceId, hash], queryFn: () => agentSpecificationApi.get(workspaceId!, hash), enabled: Boolean(session && workspaceId) });
  const lineage = useQuery({ queryKey: ['agent-specification-lineage', workspaceId, hash], queryFn: () => agentSpecificationApi.lineage(workspaceId!, hash), enabled: Boolean(session && workspaceId) });
  const parentHash = revision.data?.data.parentHash;
  const diff = useQuery({ queryKey: ['agent-specification-diff', workspaceId, parentHash, hash], queryFn: () => agentSpecificationApi.diff(workspaceId!, parentHash!, hash), enabled: Boolean(session && workspaceId && parentHash) });
  const evidence = useQuery({ queryKey: ['agent-specification-evidence', workspaceId, hash], queryFn: () => evidenceApi.list({ limit: 25, agentHash: hash, ...(workspaceId ? { workspaceId } : {}) }).then((response) => response.data), enabled: Boolean(session && workspaceId) });
  const queryClient = useQueryClient();
  const publish = useMutation({
    mutationFn: () => agentSpecificationApi.publish(workspaceId!, hash),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['agent-specification', workspaceId, hash] }),
        queryClient.invalidateQueries({ queryKey: ['agent-specifications', workspaceId] }),
      ]);
    },
  });
  const enqueue = useMutation({
    mutationFn: (inputs: Record<string, unknown>) => executionJobApi.enqueue(workspaceId!, {
      agentHash: hash,
      inputs,
      idempotencyKey: `ui-${hash.slice(0, 12)}-${Date.now()}`,
    }),
    onSuccess: (response) => setJobId(response.data.id),
  });
  const job = useQuery({
    queryKey: ['execution-job', workspaceId, jobId],
    queryFn: () => executionJobApi.get(workspaceId!, jobId!),
    enabled: Boolean(session && workspaceId && jobId),
    refetchInterval: (query) => isTerminalJob(query.state.data?.data) ? false : 1_000,
  });
  const jobState = job.data?.data?.state;
  const jobIsTerminal = isTerminalJob(job.data?.data);
  const enqueueErrorMessage = enqueue.error instanceof ApiError && enqueue.error.code === 'USER_QUOTA_EXCEEDED'
    ? 'Your daily execution quota has been reached. Ask an administrator to review your quota.'
    : 'Unable to queue this execution. Try again.';
  useEffect(() => {
    if (!jobIsTerminal) return;
    void queryClient.refetchQueries({ queryKey: ['agent-specification-evidence', workspaceId, hash], type: 'active' });
  }, [hash, jobIsTerminal, jobState, queryClient, workspaceId]);
  const cancel = useMutation({
    mutationFn: () => executionJobApi.cancel(workspaceId!, jobId!),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['execution-job', workspaceId, jobId] });
    },
  });

  const resume = useMutation({
    mutationFn: () => executionJobApi.resume(workspaceId!, jobId!),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['execution-job', workspaceId, jobId] });
    },
  });
  const jobIsPaused = jobState === 'paused';

  if (!session) return null;
  if (workspaces.isError) return <QueryError message={workspaces.error} onRetry={() => void workspaces.refetch()} />;
  if (revision.isError) return <QueryError message={revision.error} onRetry={() => void revision.refetch()} />;
  if (lineage.isError) return <QueryError message={lineage.error} onRetry={() => void lineage.refetch()} />;
  if (diff.isError) return <QueryError message={diff.error} onRetry={() => void diff.refetch()} />;
  if (evidence.isError) return <QueryError message={evidence.error} onRetry={() => void evidence.refetch()} />;
  const data: AgentSpecificationRecord | undefined = revision.data?.data;
  const specification = SpecificationSummarySchema.safeParse(data?.specification).data;
  function runRevision(): void {
    try {
      const parsed: unknown = JSON.parse(inputJson);
      if (!isJsonObject(parsed)) {
        setInputError('Inputs must be a JSON object.');
        return;
      }
      setInputError(null);
      enqueue.mutate(parsed);
    } catch {
      setInputError('Inputs must be valid JSON.');
    }
  }

  return <div className="space-y-6"><Link href="/app/agents" className="inline-flex items-center gap-1 text-xs text-text-muted hover:text-text-default"><ArrowLeft className="h-3 w-3" /> Agent specifications</Link><PageHeader eyebrow="Agent revision" title={specification?.role ?? 'Loading revision'} subtitle={specification?.objective} actions={data && <div className="flex flex-wrap items-center justify-end gap-2"><StatusPill kind={statusKindOf(data.status)} label={data.status} /><Button asChild size="sm" variant="outline"><Link href={`/app/agents/new?parent=${hash}${workspaceId ? `&workspace=${encodeURIComponent(workspaceId)}` : ''}`}>Create child revision</Link></Button>{data.status !== 'published' && data.status !== 'retired' && <Button size="sm" onClick={() => publish.mutate()} disabled={publish.isPending}>{publish.isPending ? 'Publishing…' : 'Publish revision'}</Button>}</div>} /><Surface><div className="flex items-center gap-3"><Bot className="h-5 w-5 text-brand-highlight" /><div className="text-sm text-text-muted">{data?.author ?? '—'} · {data?.changeReason ?? '—'}</div></div>{publish.isError && <p role="alert" className="mt-3 text-sm text-destructive">Unable to publish this revision. Try again after reviewing its validation state.</p>}<pre tabIndex={0} className="mt-6 max-h-[32rem] overflow-auto rounded-xl border border-border-subtle bg-surface-2 p-4 text-xs text-text-muted">{JSON.stringify(data?.specification, null, 2)}</pre></Surface><Surface><div className="flex items-center justify-between gap-3"><div><h2 className="text-sm font-semibold text-text-strong">Run this revision</h2><p className="mt-1 text-xs text-text-muted">Queue a durable execution using the configured runtime and resource budgets.</p></div>{job.data?.data && <StatusPill kind={statusKindOf(job.data.data.state)} label={job.data.data.state} />}</div><div className="mt-4 grid gap-2"><Label htmlFor="agent-run-inputs">JSON inputs</Label><Textarea id="agent-run-inputs" value={inputJson} onChange={(event) => { setInputJson(event.target.value); setInputError(null); }} rows={6} className="font-mono text-xs" aria-invalid={Boolean(inputError)} />{inputError && <p role="alert" className="text-sm text-destructive">{inputError}</p>}{enqueue.isError && <p role="alert" className="text-sm text-destructive">{enqueueErrorMessage}</p>} {job.isError && <p role="alert" className="text-sm text-destructive">Unable to read execution status. Try again.</p>}<div className="mt-2 flex flex-wrap gap-2"><Button onClick={runRevision} disabled={enqueue.isPending || !workspaceId}>{enqueue.isPending ? 'Queueing…' : 'Run revision'}</Button>{job.data?.data && !isTerminalJob(job.data.data) && <Button variant="outline" onClick={() => cancel.mutate()} disabled={cancel.isPending}>{cancel.isPending ? 'Cancelling…' : 'Cancel execution'}</Button>}{jobIsPaused && <Button variant="outline" onClick={() => resume.mutate()} disabled={resume.isPending}>{resume.isPending ? 'Resuming…' : 'Resume execution'}</Button>}</div>{resume.isError && <p role="alert" className="text-sm text-destructive">Unable to resume this execution. Try again.</p>}{cancel.isError && <p role="alert" className="text-sm text-destructive">Unable to cancel this execution. Try again.</p>}{job.data?.data?.error && (jobIsPaused
  ? <p data-testid="execution-paused" className="text-sm text-warning">Execution paused for review: {job.data.data.error}</p>
  : <p className="text-sm text-destructive">Execution failed: {job.data.data.error}</p>)}{job.data?.data?.resultJson && <pre tabIndex={0} className="max-h-48 overflow-auto rounded-lg bg-surface-2 p-3 text-xs text-text-muted">{job.data.data.resultJson}</pre>}</div></Surface>{parentHash && <Surface><div className="flex items-center justify-between"><h2 className="text-sm font-semibold text-text-strong">Changes from parent</h2><span className="text-xs text-text-subtle">{diff.data?.data.length ?? 0} change(s)</span></div>{diff.data?.data.length ? <ul className="mt-4 space-y-3">{diff.data.data.map((change) => <li key={change.path} className="rounded-lg border border-border-subtle bg-surface-2 p-3"><div className="font-mono text-xs text-text-strong">{change.path}</div><div className="mt-2 grid gap-2 text-xs sm:grid-cols-2"><pre tabIndex={0} className="overflow-auto rounded bg-surface-1 p-2 text-text-subtle">{JSON.stringify(change.before, null, 2)}</pre><pre tabIndex={0} className="overflow-auto rounded bg-surface-1 p-2 text-text-default">{JSON.stringify(change.after, null, 2)}</pre></div></li>)}</ul> : <p className="mt-4 text-sm text-text-muted">No changes from the parent revision.</p>}</Surface>}<Surface><div className="flex items-center justify-between"><h2 className="text-sm font-semibold text-text-strong">Revision lineage</h2><span className="text-xs text-text-subtle">{lineage.data?.data.length ?? 0} revision(s)</span></div><div className="mt-4 space-y-3">{(lineage.data?.data ?? []).map((revisionItem) => <div key={revisionItem.hash} className="flex flex-wrap items-center gap-2 border-l-2 border-border-subtle pl-3"><HashChip hash={revisionItem.hash} length={14} /><StatusPill kind={statusKindOf(revisionItem.status)} label={revisionItem.status} /><span className="text-xs text-text-subtle">{revisionItem.changeReason} · {formatDate(revisionItem.createdAt)}</span></div>)}</div></Surface><Surface><div className="flex items-center justify-between"><h2 className="text-sm font-semibold text-text-strong">Execution evidence</h2><span className="text-xs text-text-subtle">{evidence.data?.items.length ?? 0} record(s)</span></div>{evidence.data?.items.length ? <ul className="mt-4 divide-y divide-border-subtle">{evidence.data.items.map((item) => <EvidenceRow key={item.id} item={item} />)}</ul> : <p className="mt-4 text-sm text-text-muted">No evidence has been recorded for this revision yet.</p>}</Surface><AgentMemories workspaceId={workspaceId} agentHash={hash} /></div>;
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function isTerminalJob(job: ExecutionJob | undefined): boolean {
  return Boolean(job && ['completed', 'failed', 'cancelled', 'timed-out', 'partially-completed'].includes(job.state));
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function EvidenceRow({ item }: { item: EvidenceRecord }) {
  const kind = item.eventType.endsWith('failed') || item.eventType === 'error.observed' ? 'error' : 'active';
  return <li className="flex flex-wrap items-center gap-2 py-2 text-xs"><StatusPill kind={kind} label={item.eventType} /><span className="font-mono text-text-subtle">{item.executionId ? `execution:${item.executionId.slice(0, 10)}…` : 'system'}</span><time className="ml-auto text-text-subtle" dateTime={item.occurredAt}>{formatDate(item.occurredAt)}</time></li>;
}
