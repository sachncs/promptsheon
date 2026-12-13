'use client';

import * as React from 'react';
import Link from 'next/link';
import { Check, GitPullRequest, Link2, X } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { evalSuiteApi, getErrorMessage, mutationProposalApi, type MutationProposal, type ReleaseEnvironment } from '@/lib/api';
import { useRequireSession } from '@/hooks/use-session';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { EmptyState } from '@/components/brand/empty-state';
import { QueryError } from '@/components/brand/query-error';
import { StatusPill, statusKindOf, type StatusKind } from '@/components/brand/status-pill';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Input } from '@/components/ui/input';
import { SuiteRunProgress } from '@/components/eval/suite-run-progress';

/**
 * What a reviewer has picked and produced to evidence one proposal. Runs are
 * graded on the server; `runSuiteId` is the suite they were started on.
 */
interface EvidenceDraft {
  suiteId: string;
  datasetId: string;
  runSuiteId: string;
  candidateRunId: string;
  baselineRunId: string;
}

const EMPTY_EVIDENCE: EvidenceDraft = { suiteId: '', datasetId: '', runSuiteId: '', candidateRunId: '', baselineRunId: '' };

function riskLabel(risk: MutationProposal['risk']): StatusKind {
  return risk === 'critical' || risk === 'high' ? 'error' : risk === 'medium' ? 'review' : 'active';
}

export default function MutationProposalsPage() {
  const session = useRequireSession();
  const queryClient = useQueryClient();
  const [reasonById, setReasonById] = React.useState<Record<string, string>>({});
  const [evidenceById, setEvidenceById] = React.useState<Record<string, EvidenceDraft>>({});
  const evidenceOf = (id: string): EvidenceDraft => evidenceById[id] ?? EMPTY_EVIDENCE;
  const setEvidence = (id: string, patch: Partial<EvidenceDraft>) =>
    setEvidenceById((current) => ({ ...current, [id]: { ...(current[id] ?? EMPTY_EVIDENCE), ...patch } }));
  const [environment, setEnvironment] = React.useState<ReleaseEnvironment>('dev');
  const proposals = useQuery({
    queryKey: ['mutation-proposals'],
    queryFn: () => mutationProposalApi.list(),
    enabled: Boolean(session),
  });
  const decide = useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: 'approve' | 'reject' | 'abandon' }) => {
      const reason = reasonById[id]?.trim();
      if (!reason) throw new Error('Add a decision reason before continuing.');
      return mutationProposalApi.decide(id, decision, reason);
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['mutation-proposals'] }),
  });
  const validate = useMutation({
    mutationFn: (id: string) => mutationProposalApi.validate(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['mutation-proposals'] }),
  });
  // The server executes each side on the dataset's cases; the run IDs it returns are the only evidence it accepts.
  const executeSide = useMutation({
    mutationFn: ({ id, subject }: { id: string; subject: 'candidate' | 'source' }) => {
      const { suiteId, datasetId } = evidenceOf(id);
      return evalSuiteApi.execute(suiteId.trim(), { proposalId: id, subject, datasetId: datasetId.trim() });
    },
    // The run is started, not finished: its progress shows below, and the server accepts it as evidence once it completes.
    onSuccess: (result, { id, subject }) =>
      setEvidence(id, subject === 'candidate'
        ? { runSuiteId: result.data.suiteId, candidateRunId: result.data.id }
        : { runSuiteId: result.data.suiteId, baselineRunId: result.data.id }),
  });
  const attachEvaluation = useMutation({
    mutationFn: (id: string) => {
      const { candidateRunId, baselineRunId } = evidenceOf(id);
      return mutationProposalApi.attachEvaluation(id, { evaluationRunId: candidateRunId, baselineRunId });
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['mutation-proposals'] }),
  });
  const promote = useMutation({
    mutationFn: (id: string) => mutationProposalApi.promote(id, environment),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['mutation-proposals'] }),
  });

  // The actions are shared by every proposal, so a failure is shown only on the proposal it was for.
  const failed = [
    { error: validate.error, proposalId: validate.variables },
    { error: decide.error, proposalId: decide.variables?.id },
    { error: promote.error, proposalId: promote.variables },
    { error: attachEvaluation.error, proposalId: attachEvaluation.variables },
    { error: executeSide.error, proposalId: executeSide.variables?.id },
  ].find((action) => action.error);

  if (!session) return null;
  if (proposals.isPending) {
    return <div className="space-y-6" aria-busy="true"><PageHeader eyebrow="Build" title="Mutation proposals" subtitle="Loading candidate changes…" /><Surface className="h-72 animate-pulse bg-surface-2/40"><span className="sr-only">Loading proposals</span></Surface></div>;
  }
  if (proposals.isError) return <QueryError message={proposals.error} onRetry={() => void proposals.refetch()} />;

  const rows = proposals.data ?? [];
  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Build"
        title="Mutation proposals"
        subtitle="Review evidence-backed candidates before they can enter the release workflow. Proposals never activate themselves."
      />
      <Surface padded={false}>
        <SurfaceHeader className="px-5 pt-5" title="Candidate changes" description={`${rows.length} proposal${rows.length === 1 ? '' : 's'} in this organisation`} />
        {rows.length === 0 ? (
          <EmptyState icon={GitPullRequest} title="No mutation proposals" description="When the evolution loop finds a candidate, its rationale and risk will appear here for review." className="m-5 border-0 bg-transparent p-12 shadow-none" />
        ) : (
          <div className="divide-y divide-border-subtle border-t border-border-subtle">
            {rows.map((proposal) => {
              const actionable = proposal.status === 'validated'
                && proposal.evaluationStatus === 'passed'
                && Boolean(proposal.evaluationRunId);
              const reviewable = proposal.status === 'proposed' || proposal.status === 'validated';
              const evidence = evidenceOf(proposal.id);
              const canExecute = !executeSide.isPending && Boolean(evidence.suiteId.trim() && evidence.datasetId.trim());
              return (
                <article key={proposal.id} className="space-y-4 p-5">
                  <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs text-text-subtle">{proposal.id}</span>
                        <StatusPill kind={statusKindOf(proposal.status, 'pending')} label={proposal.status} />
                        <StatusPill kind={riskLabel(proposal.risk)} label={`${proposal.risk} risk`} />
                        <span className="rounded-full bg-surface-2 px-2 py-0.5 text-xs text-text-muted">{proposal.mutationKind}</span>
                      </div>
                      <h2 className="mt-3 text-sm font-semibold text-text-strong">{proposal.expectedOutcome}</h2>
                      <p className="mt-1 text-sm leading-relaxed text-text-muted">{proposal.rationale}</p>
                    </div>
                    <div className="shrink-0 text-left text-xs text-text-subtle lg:text-right">
                      <div>Confidence {Math.round(proposal.confidence * 100)}%</div>
                      <div className="mt-1">Source <span className="font-mono">{proposal.sourceHash.slice(0, 12)}</span></div>
                      <div className="mt-1">Candidate <span className="font-mono">{proposal.candidateHash?.slice(0, 12) ?? 'not materialised'}</span></div>
                      <div className="mt-1">
                        Evaluation {proposal.evaluationStatus}
                        {proposal.baselineScore !== null && proposal.candidateScore !== null
                          ? ` · ${Math.round(proposal.baselineScore * 100)}% → ${Math.round(proposal.candidateScore * 100)}%`
                          : ''}
                      </div>
                      <div className="mt-1">Trace {proposal.evaluationRunId ? 'attached' : 'not attached'}</div>
                    </div>
                  </div>
                  <details className="rounded-lg border border-border-subtle bg-surface-2/50 px-3 py-2 text-xs">
                    <summary className="cursor-pointer font-medium text-text-muted">View proposed changes</summary>
                    <pre tabIndex={0} className="mt-3 overflow-x-auto whitespace-pre-wrap text-text-subtle">{JSON.stringify(proposal.changes, null, 2)}</pre>
                  </details>
                  {reviewable ? (
                    <div className="grid gap-3 lg:grid-cols-[1fr_auto] lg:items-end">
                      <Textarea
                        value={reasonById[proposal.id] ?? ''}
                        onChange={(event) => setReasonById((current) => ({ ...current, [proposal.id]: event.target.value }))}
                        placeholder="Decision reason (required for auditability)"
                        rows={2}
                        aria-label={`Decision reason for ${proposal.id}`}
                      />
                      <div className="flex flex-wrap gap-2">
                        {proposal.status === 'proposed' ? (
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => validate.mutate(proposal.id)}
                            disabled={validate.isPending || !proposal.candidateHash}
                            title={proposal.candidateHash ? 'Validate the immutable candidate manifest' : 'Validation requires a materialised candidate'}
                          >
                            <Check /> Validate candidate
                          </Button>
                        ) : null}
                        {actionable ? (
                          <Button
                            size="sm"
                            onClick={() => decide.mutate({ id: proposal.id, decision: 'approve' })}
                            disabled={decide.isPending || !proposal.candidateHash}
                            title={proposal.candidateHash ? 'Approve this validated immutable candidate' : 'Approval requires a materialised candidate'}
                          >
                            <Check /> Approve
                          </Button>
                        ) : null}
                        <Button size="sm" variant="destructive" onClick={() => decide.mutate({ id: proposal.id, decision: 'reject' })} disabled={decide.isPending}>
                          <X /> Reject
                        </Button>
                      </div>
                    </div>
                  ) : proposal.status === 'approved' && !proposal.promotedReleaseId ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <label className="text-xs text-text-muted" htmlFor={`environment-${proposal.id}`}>Create draft for</label>
                      <select
                        id={`environment-${proposal.id}`}
                        value={environment}
                        onChange={(event) => setEnvironment(event.target.value as ReleaseEnvironment)}
                        className="h-8 rounded-lg border border-border-subtle bg-surface-1 px-2 text-xs text-text-default"
                      >
                        <option value="dev">Development</option>
                        <option value="staging">Staging</option>
                        <option value="prod">Production</option>
                      </select>
                      <Button size="sm" variant="outline" onClick={() => promote.mutate(proposal.id)} disabled={promote.isPending}>
                        {promote.isPending ? 'Creating draft…' : 'Create draft release'}
                      </Button>
                    </div>
                  ) : proposal.promotedReleaseId ? (
                    <p className="text-xs text-text-subtle">Draft release created: <Link className="text-brand hover:underline" href={`/app/releases/${proposal.promotedReleaseId}`}>{proposal.promotedReleaseId}</Link></p>
                  ) : proposal.decisionReason ? (
                    <p className="text-xs text-text-subtle">Decision: {proposal.decisionReason}</p>
                  ) : null}
                  {reviewable && !proposal.candidateHash && (
                    <p className="text-xs text-text-muted">This proposal cannot be approved until its immutable candidate is materialised.</p>
                  )}
                  {proposal.status === 'validated' && proposal.evaluationStatus !== 'passed' && (
                    <p className="text-xs text-text-muted">Approval is disabled until the candidate passes evaluation.</p>
                  )}
                  {proposal.status === 'validated' && proposal.evaluationStatus === 'passed' && !proposal.evaluationRunId && (
                    <p className="text-xs text-text-muted">Approval is disabled until durable evaluation evidence is attached.</p>
                  )}
                  {proposal.status === 'proposed' && proposal.candidateHash && proposal.evaluationStatus !== 'passed' ? (
                    <div className="grid gap-2 rounded-lg border border-border-subtle bg-surface-2/40 p-3 sm:grid-cols-2 sm:items-end">
                      <p className="text-xs text-text-muted sm:col-span-2">
                        {proposal.evaluationStatus === 'failed'
                          ? 'The previous evaluation did not meet the gate. Run both sides again to retry the candidate.'
                          : 'Run the candidate and its source on the same cases; the candidate must pass the suite and score at least the source.'}
                      </p>
                      <label className="text-xs text-text-muted">
                        Evaluation suite ID
                        <Input
                          className="mt-1"
                          value={evidence.suiteId}
                          onChange={(event) => setEvidence(proposal.id, { suiteId: event.target.value })}
                          aria-label={`Evaluation suite ID for ${proposal.id}`}
                        />
                      </label>
                      <label className="text-xs text-text-muted">
                        Dataset ID
                        <Input
                          className="mt-1"
                          value={evidence.datasetId}
                          onChange={(event) => setEvidence(proposal.id, { datasetId: event.target.value })}
                          aria-label={`Dataset ID for ${proposal.id}`}
                        />
                      </label>
                      <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
                        <Button size="sm" variant="outline" disabled={!canExecute} onClick={() => executeSide.mutate({ id: proposal.id, subject: 'candidate' })}>
                          Run candidate
                        </Button>
                        <Button size="sm" variant="outline" disabled={!canExecute} onClick={() => executeSide.mutate({ id: proposal.id, subject: 'source' })}>
                          Run source
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => attachEvaluation.mutate(proposal.id)}
                          disabled={attachEvaluation.isPending || !evidence.candidateRunId || !evidence.baselineRunId}
                        >
                          <Link2 /> {proposal.evaluationStatus === 'failed' ? 'Replace evidence' : 'Attach evidence'}
                        </Button>
                      </div>
                      <p className="font-mono text-[11px] text-text-subtle sm:col-span-2">
                        candidate run {evidence.candidateRunId || '—'} · source run {evidence.baselineRunId || '—'}
                      </p>
                      {evidence.candidateRunId ? (
                        <div className="sm:col-span-2">
                          <SuiteRunProgress suiteId={evidence.runSuiteId} runId={evidence.candidateRunId} label={`Candidate run for ${proposal.id}`} />
                        </div>
                      ) : null}
                      {evidence.baselineRunId ? (
                        <div className="sm:col-span-2">
                          <SuiteRunProgress suiteId={evidence.runSuiteId} runId={evidence.baselineRunId} label={`Source run for ${proposal.id}`} />
                        </div>
                      ) : null}
                      {evidence.runSuiteId ? (
                        <p className="text-xs text-text-muted sm:col-span-2">
                          The runs keep going if you leave; find them again under the{' '}
                          <Link className="text-brand hover:underline" href={`/app/eval/suites/${evidence.runSuiteId}`}>suite&apos;s run history</Link>.
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                  {failed?.proposalId === proposal.id && (
                    <p role="alert" className="text-xs text-destructive">
                      {getErrorMessage(failed.error, 'The proposal action failed. Try again.')}
                    </p>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </Surface>
    </div>
  );
}
