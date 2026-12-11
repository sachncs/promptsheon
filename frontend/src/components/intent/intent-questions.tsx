'use client';

import { useState } from 'react';
import type { IntentView } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

/** Matches the server's limit on one answer. */
const MAX_ANSWER_CHARS = 4_000;

/**
 * The open questions of an intent's current version, highest impact first,
 * each with the assumption it would settle. Unanswered questions are left out
 * of the submission, so the user can answer some now and the rest later.
 */
export function IntentQuestions({ intent, pending, onAnswer }: {
  intent: IntentView;
  pending: boolean;
  onAnswer: (answers: Array<{ assumptionId: string; answer: string }>) => void;
}) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const statementOf = new Map(intent.head.spec.assumptions.map((assumption) => [assumption.id, assumption.statement]));
  const filled = intent.head.questions
    .map((question) => ({ assumptionId: question.assumptionId, answer: (answers[question.assumptionId] ?? '').trim() }))
    .filter((answer) => answer.answer.length > 0);

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        onAnswer(filled);
      }}
    >
      {intent.head.questions.map((question) => {
        const fieldId = `answer-${question.assumptionId}`;
        return (
          <div key={question.assumptionId} className="space-y-1.5">
            <Label htmlFor={fieldId} className="flex items-baseline gap-2">
              <span className={question.impact === 'high' ? 'text-xs font-semibold uppercase text-warning' : 'text-xs font-semibold uppercase text-text-subtle'}>{question.impact}</span>
              <span className="text-text-strong">{question.question}</span>
            </Label>
            <p className="text-xs text-text-muted">Assumed so far: {statementOf.get(question.assumptionId)}</p>
            <Textarea
              id={fieldId}
              rows={2}
              maxLength={MAX_ANSWER_CHARS}
              value={answers[question.assumptionId] ?? ''}
              onChange={(event) => setAnswers((current) => ({ ...current, [question.assumptionId]: event.target.value }))}
            />
          </div>
        );
      })}
      <Button type="submit" disabled={pending || filled.length === 0}>
        {pending ? 'Updating the intent…' : `Send ${filled.length} answer${filled.length === 1 ? '' : 's'}`}
      </Button>
    </form>
  );
}
