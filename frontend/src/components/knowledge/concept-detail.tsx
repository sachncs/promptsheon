'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BadgeCheck, Archive } from 'lucide-react';
import { knowledgeApi, type ConceptView, type ResolvedRelation } from '@/lib/api';
import { getErrorMessage } from '@/lib/errors';
import { useToast } from '@/components/brand/toast';
import { QueryError } from '@/components/brand/query-error';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ConceptBadges } from './concept-badges';

/** Query key of the knowledge list; every knowledge write invalidates it. */
export const KNOWLEDGE_QUERY_KEY = ['knowledge'] as const;

function RelationList({ title, relations, onOpen }: { title: string; relations: ResolvedRelation[]; onOpen: (id: string) => void }) {
  if (relations.length === 0) return null;
  return (
    <div>
      <h3 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-text-subtle">{title}</h3>
      <ul className="mt-1 space-y-1 text-sm">
        {relations.map((relation) => (
          <li key={`${relation.type}:${relation.conceptId}`} className="flex flex-wrap items-center gap-2">
            <span className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-text-muted">{relation.type}</span>
            {relation.title === null ? (
              <span className="font-mono text-xs text-warning" title="This concept does not exist">{relation.conceptId} (missing)</span>
            ) : (
              <button type="button" className="text-left text-brand-highlight hover:underline" onClick={() => onOpen(relation.conceptId)}>
                {relation.title} <span className="font-mono text-xs text-text-muted">{relation.conceptId}</span>
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ReviewActions({ concept }: { concept: ConceptView }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [supersededBy, setSupersededBy] = useState('');
  const refresh = () => queryClient.invalidateQueries({ queryKey: KNOWLEDGE_QUERY_KEY });
  const verify = useMutation({
    mutationFn: () => knowledgeApi.verify(concept.id, concept.revision),
    onSuccess: async () => { toast({ title: 'Concept verified', description: 'Agents can now read it as human-reviewed knowledge.', variant: 'success' }); await refresh(); },
    onError: (error: unknown) => toast({ title: 'Could not verify', description: getErrorMessage(error), variant: 'destructive' }),
  });
  const deprecate = useMutation({
    mutationFn: () => knowledgeApi.deprecate(concept.id, concept.revision, supersededBy.trim() || undefined),
    onSuccess: async () => { setSupersededBy(''); toast({ title: 'Concept deprecated', description: 'Agents no longer find it in search.', variant: 'success' }); await refresh(); },
    onError: (error: unknown) => toast({ title: 'Could not deprecate', description: getErrorMessage(error), variant: 'destructive' }),
  });
  if (concept.status === 'deprecated') return null;
  return (
    <div className="space-y-3 border-t border-border-subtle pt-4">
      <Button size="sm" onClick={() => verify.mutate()} disabled={verify.isPending}>
        <BadgeCheck className="h-4 w-4" aria-hidden="true" />
        {concept.status === 'draft' ? 'Verify and publish to agents' : 'Record a review'}
      </Button>
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-48 flex-1">
          <label htmlFor="knowledge-superseded-by" className="mb-1 block text-xs text-text-muted">Replaced by (optional concept ID)</label>
          <Input id="knowledge-superseded-by" value={supersededBy} onChange={(event) => setSupersededBy(event.target.value)} placeholder="policies/refunds-2027" />
        </div>
        <Button size="sm" variant="outline" onClick={() => deprecate.mutate()} disabled={deprecate.isPending}>
          <Archive className="h-4 w-4" aria-hidden="true" />
          Deprecate
        </Button>
      </div>
    </div>
  );
}

/** Full view of one concept: text, provenance, trust and its relations in both directions. */
export function ConceptDetail({ conceptId, onOpen }: { conceptId: string; onOpen: (id: string) => void }) {
  const concept = useQuery({
    queryKey: [...KNOWLEDGE_QUERY_KEY, 'concept', conceptId],
    queryFn: () => knowledgeApi.read(conceptId),
  });
  if (concept.isError) return <QueryError message={concept.error} onRetry={() => void concept.refetch()} />;
  if (!concept.data) return <p className="text-sm text-text-muted">Loading…</p>;
  const c = concept.data;
  return (
    <article className="space-y-4" aria-label={`Concept ${c.title}`}>
      <header className="space-y-2">
        <h2 className="text-lg font-semibold text-text-strong">{c.title}</h2>
        <p className="font-mono text-xs text-text-muted">{c.id} · {c.type} · revision {c.revision}</p>
        <ConceptBadges concept={c} />
        {c.description && c.description !== c.body ? <p className="text-sm text-text-muted">{c.description}</p> : null}
        {c.aliases.length > 0 ? <p className="text-xs text-text-muted">Also called: {c.aliases.join(', ')}</p> : null}
      </header>
      {c.body ? <div className="whitespace-pre-wrap rounded-lg border border-border-subtle bg-surface-1 p-3 text-sm text-text-default">{c.body}</div> : null}
      <RelationList title="Is a kind of" relations={c.broader} onOpen={onOpen} />
      <RelationList title="Relations" relations={c.outgoing} onOpen={onOpen} />
      <RelationList title="Referenced by" relations={c.incoming} onOpen={onOpen} />
      <RelationList title="Linked from the text" relations={c.linked} onOpen={onOpen} />
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="text-text-subtle">Produced by</dt>
        <dd className="font-mono text-text-muted">{c.generated ? `${c.generated.by}${c.generated.at ? ` · ${new Date(c.generated.at).toLocaleString()}` : ''}` : 'unknown'}</dd>
        <dt className="text-text-subtle">Reviews</dt>
        <dd className="font-mono text-text-muted">{c.verified.length === 0 ? 'none' : c.verified.map((event) => event.by).join(', ')}</dd>
        {c.staleAfter ? <><dt className="text-text-subtle">Stale after</dt><dd className="text-text-muted">{new Date(c.staleAfter).toLocaleString()}</dd></> : null}
        <dt className="text-text-subtle">Sources</dt>
        <dd className="break-all text-text-muted">{c.sources.length === 0 ? 'none' : c.sources.map((source) => source.title ? `${source.title} (${source.resource})` : source.resource).join('; ')}</dd>
        <dt className="text-text-subtle">Content hash</dt>
        <dd className="truncate font-mono text-text-muted" title={c.contentHash}>{c.contentHash.slice(0, 16)}…</dd>
      </dl>
      <ReviewActions concept={c} />
    </article>
  );
}
