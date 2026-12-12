'use client';

import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, X } from 'lucide-react';
import { datasetApi, type CaseProposal } from '@/lib/api';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { QueryError } from '@/components/brand/query-error';
import { useToast } from '@/components/brand/toast';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { getErrorMessage } from '@/lib/errors';

/** Longest reason the server accepts for a decision. */
const MAX_REASON_CHARS = 2_000;

/**
 * The cases agent runs proposed for a dataset, each waiting for a person to
 * accept it into the dataset or reject it with a reason. Nothing reaches the
 * dataset until someone accepts it; the server allows admins and editors to
 * decide, and only admins for a sealed dataset.
 */
export function CaseProposals({ datasetId }: { datasetId: string }) {
  const proposals = useQuery({
    queryKey: ['dataset-proposals', datasetId],
    queryFn: () => datasetApi.proposals(datasetId),
  });

  return (
    <Surface>
      <SurfaceHeader
        title="Proposed cases"
        description="Cases agent runs proposed for this dataset. None is added until a person accepts it."
      />
      {proposals.isPending ? (
        <p className="text-sm text-text-muted" aria-busy="true">Loading proposed cases…</p>
      ) : proposals.isError ? (
        <QueryError message={proposals.error} onRetry={() => void proposals.refetch()} />
      ) : proposals.data.length === 0 ? (
        <p className="text-sm text-text-muted">No proposed cases are waiting.</p>
      ) : (
        <ul className="space-y-4">
          {proposals.data.map((proposal) => (
            <ProposalItem key={proposal.id} datasetId={datasetId} proposal={proposal} />
          ))}
        </ul>
      )}
    </Surface>
  );
}

function ProposalItem({ datasetId, proposal }: { datasetId: string; proposal: CaseProposal }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [reason, setReason] = React.useState('');
  const reasonId = `proposal-reason-${proposal.id}`;

  const decide = useMutation({
    mutationFn: (accept: boolean) => datasetApi.decideProposal(datasetId, proposal.id, { accept, reason: reason.trim() }),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ['dataset-proposals', datasetId] });
      void queryClient.invalidateQueries({ queryKey: ['datasets'] });
      toast({ title: result.decision === 'accepted' ? 'Case added to the dataset' : 'Proposal rejected', variant: 'success' });
    },
    onError: (error) => toast({ title: 'Decision failed', variant: 'destructive', description: getErrorMessage(error) }),
  });

  const canDecide = reason.trim().length > 0 && !decide.isPending;

  return (
    <li className="rounded-lg border border-border-subtle p-4" aria-label={`Proposed case: ${proposal.case.description}`}>
      <p className="text-sm font-medium text-text-strong">{proposal.case.description}</p>
      <p className="mt-1 text-sm text-text-muted">{proposal.rationale}</p>
      <dl className="mt-3 grid gap-3 sm:grid-cols-2">
        <div>
          <dt className="text-xs uppercase tracking-wider text-text-subtle">Inputs</dt>
          <dd><pre tabIndex={0} className="mt-1 max-h-48 overflow-auto rounded-md bg-surface-2 p-2 font-mono text-xs">{proposal.case.inputs}</pre></dd>
        </div>
        <div>
          <dt className="text-xs uppercase tracking-wider text-text-subtle">Expected</dt>
          <dd><pre tabIndex={0} className="mt-1 max-h-48 overflow-auto rounded-md bg-surface-2 p-2 font-mono text-xs">{proposal.case.expected}</pre></dd>
        </div>
      </dl>
      <p className="mt-2 text-xs text-text-subtle">
        Proposed by {proposal.proposedBy} in run <span className="font-mono">{proposal.executionId}</span>,{' '}
        <time dateTime={proposal.proposedAt}>{new Date(proposal.proposedAt).toLocaleString()}</time>
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-3">
        <div className="min-w-64 flex-1">
          <label htmlFor={reasonId} className="text-xs uppercase tracking-wider text-text-subtle">Reason for your decision</label>
          <Input
            id={reasonId}
            value={reason}
            maxLength={MAX_REASON_CHARS}
            disabled={decide.isPending}
            onChange={(event) => setReason(event.target.value)}
            className="mt-2"
          />
        </div>
        <Button onClick={() => decide.mutate(true)} disabled={!canDecide}>
          <Check className="mr-1.5 size-3.5" />
          Accept into dataset
        </Button>
        <Button variant="outline" onClick={() => decide.mutate(false)} disabled={!canDecide}>
          <X className="mr-1.5 size-3.5" />
          Reject
        </Button>
      </div>
    </li>
  );
}
