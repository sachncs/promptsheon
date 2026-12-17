'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2 } from 'lucide-react';
import { useRequireSession } from '@/hooks/use-session';
import { ApiError, intentApi, type IntentExampleReview, type IntentGap, type IntentView } from '@/lib/api';
import { getErrorMessage } from '@/lib/errors';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { QueryError } from '@/components/brand/query-error';
import { Button } from '@/components/ui/button';
import { IntentQuestions } from '@/components/intent/intent-questions';
import { IntentExamples } from '@/components/intent/intent-examples';
import { intentStatusOf } from '@/components/intent/intent-status';
import { IntentPlan } from '@/components/intent/intent-plan';
import { IntentBuilds } from '@/components/intent/intent-builds';
import { IntentOutcomeRunner } from '@/components/intent/intent-outcome';
import { IntentArchitect, INTENT_BUILDS_SECTION_ID } from '@/components/intent/intent-architect';
import { IntentJourney, INTENT_SECTION } from '@/components/intent/intent-journey';
import { IntentProduction } from '@/components/intent/intent-production';
import { IntentHistory } from '@/components/intent/intent-history';

function describeGap(gap: IntentGap): string {
  switch (gap.kind) {
    case 'open-assumption': return `Answer the ${gap.impact}-impact question about “${gap.id}”.`;
    case 'unreviewed-example': return `Review example “${gap.id}”.`;
    case 'no-accepted-example': return 'Accept or correct at least one example.';
    case 'no-criteria': return 'The intent has no acceptance criteria yet; answer the questions so they can be written.';
  }
}

/** A conflict means someone changed the intent since this page loaded. */
function isConflict(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409;
}

export default function IntentPage() {
  const session = useRequireSession();
  const qc = useQueryClient();
  const { intentId } = useParams<{ intentId: string }>();
  const queryKey = ['intents', 'detail', intentId];
  const intent = useQuery({ queryKey, queryFn: () => intentApi.get(intentId), enabled: Boolean(session && intentId) });

  const settle = {
    onSuccess: (updated: IntentView) => {
      qc.setQueryData(queryKey, updated);
      void qc.invalidateQueries({ queryKey: ['intents'], exact: false, refetchType: 'none' });
    },
    onError: (error: unknown) => {
      if (isConflict(error)) void intent.refetch();
    },
  };
  const answer = useMutation({
    mutationFn: (answers: Array<{ assumptionId: string; answer: string }>) => intentApi.answer(intentId, intent.data?.head.seq ?? 0, answers),
    ...settle,
  });
  const review = useMutation({
    mutationFn: ({ exampleId, decision }: { exampleId: string; decision: IntentExampleReview }) => intentApi.reviewExample(intentId, intent.data?.head.seq ?? 0, exampleId, decision),
    ...settle,
  });
  const confirm = useMutation({
    mutationFn: () => intentApi.confirm(intentId, intent.data?.head.seq ?? 0),
    ...settle,
  });
  const planKey = ['intents', 'plan', intentId];
  const plan = useQuery({ queryKey: planKey, queryFn: () => intentApi.plan(intentId), enabled: Boolean(session && intentId) });
  const makePlan = useMutation({
    mutationFn: (seq: number) => intentApi.makePlan(intentId, seq),
    onSuccess: (made) => qc.setQueryData(planKey, made),
  });

  if (!session) return null;
  if (intent.isError) return <QueryError message={intent.error} onRetry={() => void intent.refetch()} />;
  if (!intent.data) return <p className="text-sm text-text-muted" aria-busy="true">Loading intent…</p>;
  const view = intent.data;
  const { spec } = view.head;
  const status = intentStatusOf(view);
  const pending = answer.isPending || review.isPending || confirm.isPending || makePlan.isPending;
  const failure = [answer.error, review.error, confirm.error, makePlan.error].find(Boolean);
  const confirmedSeq = view.confirmedSeq;
  const planIsCurrent = plan.data?.current === true;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Intent"
        title={spec.goal}
        subtitle={`Version ${view.head.seq}${view.confirmedSeq ? ` · confirmed version ${view.confirmedSeq}` : ''}`}
        actions={(
          <>
            <span className={status.className}>{status.label}</span>
            <Link href="/app/intents" className="text-sm text-text-muted hover:underline">All intents</Link>
          </>
        )}
      />
      {failure ? (
        <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {isConflict(failure) ? 'Someone changed this intent while you were looking at it. It has been reloaded; check it and try again.' : getErrorMessage(failure)}
        </p>
      ) : null}

      <IntentJourney view={view} plan={plan.data} />

      <Surface>
        <SurfaceHeader title="What we understood" description="If this is wrong, answer the questions below to correct it." />
        <p className="text-sm text-text-strong">{view.head.restatement}</p>
        <details className="mt-3 text-xs text-text-muted">
          <summary className="cursor-pointer">Your original request</summary>
          <p className="mt-2 whitespace-pre-wrap">{view.request}</p>
        </details>
      </Surface>

      {view.head.questions.length > 0 ? (
        <Surface id={INTENT_SECTION.questions}>
          <SurfaceHeader title="Questions that would change what gets built" description="Most important first. Answer any you can; the rest stay open." />
          <IntentQuestions key={view.head.seq} intent={view} pending={pending} onAnswer={(answers) => answer.mutate(answers)} />
        </Surface>
      ) : null}

      <Surface id={INTENT_SECTION.examples}>
        <SurfaceHeader title="Examples" description="Accept the ones that are right, correct the ones that are close, reject the ones that are wrong." />
        <IntentExamples intent={view} pending={pending} onReview={(exampleId, decision) => review.mutate({ exampleId, decision })} />
      </Surface>

      <Surface>
        <SurfaceHeader title="Acceptance criteria" />
        {spec.criteria.length === 0 ? <p className="text-sm text-text-muted">None yet.</p> : (
          <ul className="space-y-2 text-sm">
            {spec.criteria.map((criterion) => (
              <li key={criterion.id}><span className="text-text-subtle">Given</span> {criterion.given}, <span className="text-text-subtle">when</span> {criterion.when}, <span className="text-text-subtle">then</span> {criterion.then}.</li>
            ))}
          </ul>
        )}
        {spec.permissions.length > 0 ? (
          <>
            <h3 className="mt-4 text-sm font-medium text-text-strong">Access it will ask for</h3>
            <ul className="mt-1 space-y-1 text-sm">
              {spec.permissions.map((permission) => <li key={`${permission.resource}:${permission.access}`}><span className="font-mono">{permission.access}</span> {permission.resource}: <span className="text-text-muted">{permission.reason}</span></li>)}
            </ul>
          </>
        ) : null}
        {spec.nonGoals.length > 0 ? (
          <>
            <h3 className="mt-4 text-sm font-medium text-text-strong">It will not</h3>
            <ul className="mt-1 list-disc space-y-1 pl-5 text-sm">{spec.nonGoals.map((nonGoal) => <li key={nonGoal}>{nonGoal}</li>)}</ul>
          </>
        ) : null}
      </Surface>

      <Surface id={INTENT_SECTION.confirm}>
        <SurfaceHeader title="Confirm" description="Confirming this version is what the agent is built and tested against." />
        {view.gaps.length > 0 ? (
          <ul className="mb-3 list-disc space-y-1 pl-5 text-sm text-text-muted">{view.gaps.map((gap) => <li key={'id' in gap ? `${gap.kind}:${gap.id}` : gap.kind}>{describeGap(gap)}</li>)}</ul>
        ) : null}
        {view.confirmedSeq === view.head.seq ? (
          <p className="flex items-center gap-2 text-sm text-success"><CheckCircle2 className="size-4" aria-hidden="true" /> This version is confirmed.</p>
        ) : (
          <Button type="button" disabled={pending || view.gaps.length > 0} onClick={() => confirm.mutate()}>
            {confirm.isPending ? 'Confirming…' : `Confirm version ${view.head.seq}`}
          </Button>
        )}
      </Surface>

      {confirmedSeq !== null ? (
        <Surface id={INTENT_SECTION.architect}>
          <SurfaceHeader title="Build and evaluate" description="Plan, build and evaluate the confirmed version in one run. You can also take each step yourself below." />
          <IntentArchitect intentId={intentId} workspaceId={view.workspaceId} confirmedSeq={confirmedSeq} />
        </Surface>
      ) : null}

      {confirmedSeq !== null ? (
        <Surface id={INTENT_SECTION.plan}>
          <SurfaceHeader title="Plan" description="The agents that will be built for the confirmed version, and what they will be tested against." />
          {plan.isError ? <QueryError message={plan.error} onRetry={() => void plan.refetch()} /> : null}
          {plan.data ? <IntentPlan view={plan.data} /> : null}
          {planIsCurrent ? null : (
            <Button type="button" className="mt-3" disabled={pending || plan.isLoading} onClick={() => makePlan.mutate(confirmedSeq)}>
              {makePlan.isPending ? 'Planning…' : plan.data ? `Plan version ${confirmedSeq} again` : `Plan version ${confirmedSeq}`}
            </Button>
          )}
        </Surface>
      ) : null}

      {confirmedSeq !== null ? (
        <div id={INTENT_BUILDS_SECTION_ID} className="scroll-mt-6">
          <Surface>
            <SurfaceHeader title="Builds" description="Capability versions built from this intent, with the access each asks for. A build of an older version is out of date and must be rebuilt." />
            <IntentBuilds intentId={intentId} workspaceId={view.workspaceId} confirmedSeq={confirmedSeq} canBuild={planIsCurrent} settings={planIsCurrent ? plan.data?.plan.settings ?? [] : []} />
          </Surface>
        </div>
      ) : null}

      {confirmedSeq !== null ? (
        <Surface>
          <SurfaceHeader title="Run a task" description="Deliver one outcome from the confirmed build: it is run, every criterion and non-goal is verified, and it is revised until they are met or the budget runs out." />
          <IntentOutcomeRunner intentId={intentId} confirmedSeq={confirmedSeq} />
        </Surface>
      ) : null}

      {confirmedSeq !== null ? (
        <Surface id={INTENT_SECTION.production}>
          <SurfaceHeader title="Released and observed" description="What was released from the confirmed build, the runs recorded for it, and what the observer and the platform decided about it." />
          <IntentProduction intentId={intentId} confirmedSeq={confirmedSeq} />
        </Surface>
      ) : null}

      <Surface id={INTENT_SECTION.history}>
        <SurfaceHeader title="Versions" description="Every version of this intent, what changed in each, and exactly what was confirmed." />
        <IntentHistory intentId={intentId} confirmedSeq={view.confirmedSeq} headSeq={view.head.seq} />
      </Surface>
    </div>
  );
}
