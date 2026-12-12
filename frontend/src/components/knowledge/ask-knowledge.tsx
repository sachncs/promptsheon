'use client';

import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { BadgeCheck, MessageSquareQuote, ShieldAlert, Wand2 } from 'lucide-react';
import { knowledgeApi, type CitedAnswer } from '@/lib/api';
import { getErrorMessage } from '@/lib/errors';
import { useToast } from '@/components/brand/toast';
import { Field } from '@/components/brand/field';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

const PROBLEM_LABELS: Record<CitedAnswer['faithfulness']['problems'][number]['kind'], string> = {
  uncited: 'cites nothing',
  'unknown-source': 'cites a section that was not retrieved',
  misquote: 'quotes words its source does not contain',
  unsupported: 'is not borne out by its quotes',
};

function FaithfulnessNote({ answer }: { answer: CitedAnswer }) {
  const { faithful, supportChecked, problems } = answer.faithfulness;
  if (faithful) {
    return <p className="flex items-center gap-1.5 text-sm text-success"><BadgeCheck className="h-4 w-4" aria-hidden="true" />Every claim quotes a retrieved section that bears it out.</p>;
  }
  return (
    <div role="alert" className="space-y-1 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-warning">
      <p className="flex items-center gap-1.5 font-medium"><ShieldAlert className="h-4 w-4" aria-hidden="true" />Do not rely on this answer as it stands.</p>
      <ul className="list-disc pl-5">
        {problems.map((problem) => <li key={`${problem.claim}:${problem.kind}:${problem.citationId ?? ''}`}>Claim {problem.claim + 1} {PROBLEM_LABELS[problem.kind]}{problem.citationId ? ` (${problem.citationId})` : ''}.</li>)}
        {supportChecked ? null : <li>Whether the quotes bear out the claims could not be checked.</li>}
      </ul>
    </div>
  );
}

/**
 * Ask the knowledge base a question: Claude answers from retrieved sections,
 * every claim quoting the section it rests on, and the quotes are checked
 * against their sources before the answer is shown.
 */
export function AskKnowledge({ onOpen }: { onOpen: (conceptId: string) => void }) {
  const { toast } = useToast();
  const [question, setQuestion] = useState('');
  const ask = useMutation({
    mutationFn: () => knowledgeApi.answer(question.trim()),
    onError: (error: unknown) => toast({ title: 'Could not answer the question', description: getErrorMessage(error), variant: 'destructive' }),
  });
  const contextualize = useMutation({
    mutationFn: () => knowledgeApi.contextualize(),
    onSuccess: (result) => toast({
      title: `Search context written for ${result.written} section${result.written === 1 ? '' : 's'}`,
      description: result.failed || result.skipped ? `${result.failed} failed and ${result.skipped} were skipped; run it again to retry them.` : 'Sections are now found by what they mean in their document, not only by their words.',
      variant: result.failed ? 'warning' : 'success',
    }),
    onError: (error: unknown) => toast({ title: 'Could not write search contexts', description: getErrorMessage(error), variant: 'destructive' }),
  });
  const answer = ask.data;
  const sourceOf = new Map((answer?.retrieval.chunks ?? []).map((chunk) => [chunk.citationId, chunk] as const));

  return (
    <Surface>
      <SurfaceHeader
        title="Ask the knowledge base"
        description="Claude answers only from the sections it retrieves, quoting the section behind each claim. Quotes are checked against their sources before you see them."
        actions={(
          <Button variant="outline" size="sm" onClick={() => contextualize.mutate()} disabled={contextualize.isPending} title="Admins: have Claude write a short search context for sections that have none">
            <Wand2 className="h-4 w-4" aria-hidden="true" />
            {contextualize.isPending ? 'Writing contexts…' : 'Write search contexts'}
          </Button>
        )}
      />
      <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); if (question.trim()) ask.mutate(); }}>
        <Field label="Question" htmlFor="ask-question" className="min-w-60 flex-1">
          <Input id="ask-question" value={question} onChange={(event) => setQuestion(event.target.value)} maxLength={1000} placeholder="Can a customer return boots they have worn outdoors?" />
        </Field>
        <Button type="submit" disabled={ask.isPending || !question.trim()}>
          <MessageSquareQuote className="h-4 w-4" aria-hidden="true" />
          {ask.isPending ? 'Answering…' : 'Ask'}
        </Button>
      </form>
      {answer ? (
        <div className="mt-4 space-y-3" aria-live="polite">
          {answer.unanswerable ? (
            <p className="text-sm text-text-muted">The knowledge base does not answer this question.</p>
          ) : (
            <ol className="space-y-3">
              {answer.claims.map((claim, index) => (
                <li key={`${index}:${claim.text}`} className="space-y-1.5">
                  <p className="text-sm text-text-strong">{claim.text}</p>
                  {claim.citations.map((citation) => {
                    const source = sourceOf.get(citation.citationId);
                    return (
                      <blockquote key={`${citation.citationId}:${citation.quote}`} className="border-l-2 border-border-subtle pl-3 text-xs text-text-muted">
                        “{citation.quote}”{' '}
                        {source ? (
                          <button type="button" className="text-brand hover:underline" onClick={() => onOpen(source.conceptId)}>
                            {source.title}{source.heading ? ` › ${source.heading}` : ''}
                          </button>
                        ) : <span className="font-mono">{citation.citationId}</span>}
                      </blockquote>
                    );
                  })}
                </li>
              ))}
            </ol>
          )}
          {answer.unanswerable ? null : <FaithfulnessNote answer={answer} />}
          {answer.retrieval.degraded.length > 0 ? (
            <p className="text-xs text-text-subtle">Retrieval fell back to plain search for: {answer.retrieval.degraded.join(', ')}.</p>
          ) : null}
        </div>
      ) : null}
    </Surface>
  );
}
