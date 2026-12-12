'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { accessRequestApi, type AccessRequest } from '@/lib/api';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { QueryError } from '@/components/brand/query-error';
import { StatusPill } from '@/components/brand/status-pill';
import { INTENT_BUILDS_SECTION_ID } from '@/components/intent/intent-architect';

const ACCESS_LABEL: Record<AccessRequest['access'], string> = { read: 'Read', write: 'Write', execute: 'Run' };

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(undefined, { dateStyle: 'medium' });
}

/** The terms a grant was given on, and what is left of it; empty for a denial. */
function grantTerms(request: AccessRequest, now: number): string {
  if (request.status !== 'granted') return '';
  const parts: string[] = [];
  if (request.expiresAt !== null) parts.push(`${Date.parse(request.expiresAt) <= now ? 'expired' : 'until'} ${formatDate(request.expiresAt)}`);
  if (request.maxCalls !== null) parts.push(`${request.callsUsed.toLocaleString()} of ${request.maxCalls.toLocaleString()} calls used`);
  if (request.dataCeiling !== null) parts.push(`data up to ${request.dataCeiling}`);
  return parts.join(', ');
}

/**
 * The organization's access requests: what each intent build may do (the
 * tools it asked for and what was granted, for how long and on what data),
 * what waits for a person's decision, and who decided the rest. Deciding
 * happens on the intent's builds, which this links to.
 */
export function AccessRequests() {
  const requests = useQuery({ queryKey: ['access-requests'], queryFn: () => accessRequestApi.list() });
  const pending = requests.data?.filter((request) => request.status === 'pending') ?? [];
  const decided = requests.data?.filter((request) => request.status !== 'pending') ?? [];
  // As of when the data was read, so the render stays pure.
  const now = requests.dataUpdatedAt;

  return (
    <Surface>
      <SurfaceHeader
        title="Access requests"
        description="Tools the agents built from intents asked to use. A person other than whoever made the build decides each one, on the intent's page."
      />
      {requests.isError ? <QueryError message={requests.error} onRetry={() => void requests.refetch()} /> : null}
      {requests.isLoading ? <p className="text-sm text-text-muted" role="status">Loading access requests…</p> : null}
      {requests.data?.length === 0 ? <p className="text-sm text-text-muted">No agent built from an intent has asked for access yet.</p> : null}
      {requests.data && requests.data.length > 0 ? (
        <div className="space-y-5 text-sm">
          <section aria-labelledby="access-waiting">
            <h3 id="access-waiting" className="font-medium text-text-strong">Waiting for a decision ({pending.length})</h3>
            {pending.length === 0 ? <p className="mt-1 text-text-muted">Nothing is waiting.</p> : (
              <ul className="mt-2 space-y-2">
                {pending.map((request) => (
                  <RequestRow key={request.id} request={request}>
                    <span className="text-text-muted">asked {formatDate(request.requestedAt)}</span>
                    <Link href={`/app/intents/${encodeURIComponent(request.intentId)}#${INTENT_BUILDS_SECTION_ID}`} className="text-brand underline underline-offset-2">Decide on the intent</Link>
                  </RequestRow>
                ))}
              </ul>
            )}
          </section>
          <section aria-labelledby="access-decided">
            <h3 id="access-decided" className="font-medium text-text-strong">Decided ({decided.length})</h3>
            {decided.length === 0 ? <p className="mt-1 text-text-muted">Nothing has been decided yet.</p> : (
              <ul className="mt-2 space-y-2">
                {decided.map((request) => {
                  const terms = grantTerms(request, now);
                  return (
                    <RequestRow key={request.id} request={request}>
                      <span className="text-text-muted">
                        {request.status === 'granted' ? 'Granted' : 'Denied'} by {request.deciderEmail ?? request.decidedBy ?? 'an unknown person'}
                        {request.decidedAt ? ` on ${formatDate(request.decidedAt)}` : ''}{terms ? `: ${terms}` : ''}
                      </span>
                    </RequestRow>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      ) : null}
    </Surface>
  );
}

function RequestRow({ request, children }: { request: AccessRequest; children: ReactNode }) {
  return (
    <li className="space-y-1 rounded-lg border border-border-subtle p-3" aria-label={`${ACCESS_LABEL[request.access]} ${request.resource} for ${request.intentGoal}`}>
      <div className="flex flex-wrap items-center gap-2">
        <StatusPill kind={request.status === 'granted' ? 'active' : request.status === 'denied' ? 'rejected' : 'pending'} label={request.status === 'pending' ? 'Waiting' : request.status === 'granted' ? 'Granted' : 'Denied'} />
        <span className="font-medium text-text-strong">{ACCESS_LABEL[request.access]} <span className="font-mono">{request.resource}</span></span>
        <span className="text-text-muted">for</span>
        <Link href={`/app/intents/${encodeURIComponent(request.intentId)}`} className="text-brand underline underline-offset-2">{request.intentGoal}</Link>
        <span className="text-text-muted">(capability version {request.capabilityVersion}, built from intent version {request.buildSeq})</span>
      </div>
      <p className="text-text-muted">Why: {request.reason}</p>
      <p className="flex flex-wrap gap-3">{children}</p>
    </li>
  );
}
