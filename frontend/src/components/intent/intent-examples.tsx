'use client';

import { useState } from 'react';
import type { IntentExampleReview, IntentView } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';

type Example = IntentView['head']['spec']['examples'][number];

const KIND_LABEL: Record<Example['kind'], string> = { typical: 'Typical', edge: 'Edge case', refusal: 'Should refuse' };
const STATUS_LABEL: Record<Example['status'], string> = { proposed: 'Not reviewed', accepted: 'Accepted', rejected: 'Rejected', corrected: 'Corrected' };

/**
 * Examples of what the agent is given and what it should answer. Accepting,
 * rejecting or correcting them is how the user confirms the intent without
 * reading the spec itself.
 */
export function IntentExamples({ intent, pending, onReview }: {
  intent: IntentView;
  pending: boolean;
  onReview: (exampleId: string, review: IntentExampleReview) => void;
}) {
  return (
    <ul className="space-y-4">
      {intent.head.spec.examples.map((example) => (
        <ExampleCard key={example.id} example={example} pending={pending} onReview={(review) => onReview(example.id, review)} />
      ))}
    </ul>
  );
}

function ExampleCard({ example, pending, onReview }: { example: Example; pending: boolean; onReview: (review: IntentExampleReview) => void }) {
  const [correcting, setCorrecting] = useState(false);
  const [correction, setCorrection] = useState(example.correction || example.expectedOutput);
  return (
    <li className="space-y-3 rounded-lg border border-border-subtle p-4" aria-label={`Example ${example.id}`}>
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-semibold uppercase text-text-subtle">{KIND_LABEL[example.kind]}</span>
        <span className="text-text-muted">{STATUS_LABEL[example.status]}</span>
      </div>
      <div>
        <div className="text-xs font-medium text-text-subtle">Given</div>
        <pre className="whitespace-pre-wrap break-words font-sans text-sm text-text-default">{example.input}</pre>
      </div>
      <div>
        <div className="text-xs font-medium text-text-subtle">{example.status === 'corrected' ? 'Should answer (your correction)' : 'Should answer'}</div>
        <pre className="whitespace-pre-wrap break-words font-sans text-sm text-text-strong">{example.status === 'corrected' ? example.correction : example.expectedOutput}</pre>
      </div>
      {correcting ? (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            onReview({ decision: 'correct', correction: correction.trim() });
            setCorrecting(false);
          }}
        >
          <Textarea aria-label={`Correct answer for example ${example.id}`} rows={3} value={correction} onChange={(event) => setCorrection(event.target.value)} />
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={pending || !correction.trim()}>Save correction</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setCorrecting(false)}>Cancel</Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" disabled={pending || example.status === 'accepted'} onClick={() => onReview({ decision: 'accept' })}>Accept</Button>
          <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => setCorrecting(true)}>Correct</Button>
          <Button type="button" size="sm" variant="ghost" disabled={pending || example.status === 'rejected'} onClick={() => onReview({ decision: 'reject' })}>Reject</Button>
        </div>
      )}
    </li>
  );
}
