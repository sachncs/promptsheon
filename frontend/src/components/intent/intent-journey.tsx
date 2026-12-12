'use client';

import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { autonomyApi, intentApi, type DecisionRecord, type IntentBuildView, type IntentPlanView, type IntentView } from '@/lib/api';
import { StatusPill, type StatusKind } from '@/components/brand/status-pill';
import { INTENT_BUILDS_SECTION_ID } from '@/components/intent/intent-architect';

/** Ids of the intent page's sections, which the journey links to. */
export const INTENT_SECTION = {
  questions: 'intent-questions',
  examples: 'intent-examples',
  confirm: 'intent-confirm',
  architect: 'intent-architect',
  plan: 'intent-plan',
  builds: INTENT_BUILDS_SECTION_ID,
  production: 'intent-production',
  history: 'intent-history',
} as const;

/** The action an architect run records when it evaluates a build on its dev cases. */
const EVALUATE_ACTION = 'architect.evaluate';
/** Release statuses in which a release serves traffic. */
const SERVING = new Set(['canary', 'active']);
/** Decisions about the intent searched for its latest evaluation. */
const DECISION_LOOKBACK = 100;

const EvaluationEvidenceSchema = z.object({ outcome: z.string(), intentSeq: z.number().int().optional(), buildId: z.string().optional() });

type StageState = 'done' | 'waiting' | 'stale' | 'todo';
const STATE: Record<StageState, { kind: StatusKind; label: string }> = {
  done: { kind: 'active', label: 'Done' },
  waiting: { kind: 'warning', label: 'Needs you' },
  stale: { kind: 'warning', label: 'Out of date' },
  todo: { kind: 'neutral', label: 'Not yet' },
};

interface Stage {
  name: string;
  state: StageState;
  detail: string;
  section: string;
}

/** The build of the confirmed version, if it is built: the newest current one. */
export function currentBuildOf(builds: IntentBuildView[] | undefined, confirmedSeq: number | null): IntentBuildView | undefined {
  return confirmedSeq === null ? undefined : builds?.find((build) => build.current && build.seq === confirmedSeq);
}

/** The newest evaluation the architect recorded for `build`, if any. */
function latestEvaluation(decisions: DecisionRecord[] | undefined, build: IntentBuildView | undefined): DecisionRecord | undefined {
  if (!build) return undefined;
  return decisions?.find((decision) => {
    if (decision.action !== EVALUATE_ACTION) return false;
    const evidence = EvaluationEvidenceSchema.safeParse(decision.evidence);
    return evidence.success && evidence.data.buildId === build.id;
  });
}

function evaluationStage(decision: DecisionRecord | undefined, built: boolean): Stage {
  const section = INTENT_SECTION.architect;
  if (!built) return { name: 'Evaluated', state: 'todo', detail: 'Build first, then evaluate on the dev cases.', section };
  if (!decision) return { name: 'Evaluated', state: 'todo', detail: 'Not evaluated on its dev cases yet.', section };
  const outcome = EvaluationEvidenceSchema.safeParse(decision.evidence).data?.outcome;
  const when = new Date(decision.createdAt).toLocaleString();
  return outcome === 'done'
    ? { name: 'Evaluated', state: 'done', detail: `${decision.reason} (${when})`, section }
    : { name: 'Evaluated', state: 'waiting', detail: `Last evaluation ${outcome ?? 'ended'}: ${decision.reason} (${when})`, section };
}

/** Every stage of the journey, from what is recorded about the intent. */
function stagesOf(view: IntentView, plan: IntentPlanView | null | undefined, builds: IntentBuildView[] | undefined, decisions: DecisionRecord[] | undefined): Stage[] {
  const { confirmedSeq, head } = view;
  const exampleGaps = view.gaps.filter((gap) => gap.kind === 'unreviewed-example' || gap.kind === 'no-accepted-example').length;
  const build = currentBuildOf(builds, confirmedSeq);
  const pendingGrants = build?.grants.filter((grant) => grant.status === 'pending').length ?? 0;
  const serving = build?.releases.filter((release) => SERVING.has(release.status)) ?? [];
  const stages: Stage[] = [
    {
      name: 'Questions answered',
      state: head.questions.length === 0 ? 'done' : 'waiting',
      detail: head.questions.length === 0 ? 'No questions are open.' : `${head.questions.length} question${head.questions.length === 1 ? '' : 's'} open.`,
      section: INTENT_SECTION.questions,
    },
    {
      name: 'Examples reviewed',
      state: exampleGaps === 0 ? 'done' : 'waiting',
      detail: exampleGaps === 0 ? `${head.spec.examples.filter((example) => example.status !== 'proposed').length} of ${head.spec.examples.length} reviewed.` : 'Some examples still need a review.',
      section: INTENT_SECTION.examples,
    },
    {
      name: 'Confirmed',
      state: confirmedSeq === head.seq ? 'done' : confirmedSeq === null ? (view.gaps.length === 0 ? 'waiting' : 'todo') : 'stale',
      detail: confirmedSeq === null ? 'Not confirmed yet.' : confirmedSeq === head.seq ? `Confirmed version ${confirmedSeq}.` : `Confirmed version ${confirmedSeq}; version ${head.seq} has changes that are not.`,
      section: INTENT_SECTION.confirm,
    },
    {
      name: 'Planned',
      state: plan?.current ? 'done' : plan ? 'stale' : 'todo',
      detail: plan ? `${plan.plan.nodes.length} agent${plan.plan.nodes.length === 1 ? '' : 's'} planned for version ${plan.plan.intentSeq}.` : 'Not planned yet.',
      section: INTENT_SECTION.plan,
    },
    {
      name: 'Built',
      state: build ? 'done' : builds?.length ? 'stale' : 'todo',
      detail: build ? `Capability version ${build.version}.` : builds?.length ? 'Built from an older version: rebuild it.' : 'Not built yet.',
      section: INTENT_SECTION.builds,
    },
    {
      name: 'Access decided',
      state: !build ? 'todo' : pendingGrants > 0 ? 'waiting' : 'done',
      detail: !build ? 'Decided once it is built.' : pendingGrants > 0 ? `${pendingGrants} request${pendingGrants === 1 ? '' : 's'} waiting for a person other than whoever built it.` : build.grants.length === 0 ? 'It asks for no access.' : 'Every request is decided.',
      section: INTENT_SECTION.builds,
    },
    evaluationStage(latestEvaluation(decisions, build), Boolean(build)),
    {
      name: 'Released',
      state: !build ? 'todo' : serving.length > 0 ? 'done' : build.releases.length > 0 ? 'waiting' : 'todo',
      detail: !build ? 'Released once it is built.' : build.releases.length === 0 ? 'Not released.' : build.releases.map((release) => `${release.environment}: ${release.status}`).join(', '),
      section: INTENT_SECTION.production,
    },
  ];
  return stages;
}

/**
 * Where the intent is on its way from a request to an observed agent: each
 * stage's state from what is recorded (the intent, its plan, its builds and
 * their access and releases, and the architect's evaluation decisions), with
 * a link to the section where the next step is taken.
 */
export function IntentJourney({ view, plan }: { view: IntentView; plan: IntentPlanView | null | undefined }) {
  const confirmed = view.confirmedSeq !== null;
  const builds = useQuery({ queryKey: ['intents', 'builds', view.id], queryFn: () => intentApi.builds(view.id), enabled: confirmed });
  const decisions = useQuery({
    queryKey: ['decisions', 'intent', view.id],
    queryFn: () => autonomyApi.decisions({ subjectKind: 'intent', subjectId: view.id, limit: DECISION_LOOKBACK }),
    enabled: confirmed,
  });
  const stages = stagesOf(view, plan, builds.data, decisions.data);
  const next = stages.find((stage) => stage.state !== 'done');

  return (
    <nav aria-label="Journey" className="space-y-3">
      <ol className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {stages.map((stage, index) => {
          const state = STATE[stage.state];
          return (
            <li key={stage.name} aria-current={stage === next ? 'step' : undefined} className={`rounded-lg border p-3 text-sm ${stage === next ? 'border-brand' : 'border-border-subtle'}`}>
              <div className="flex items-center justify-between gap-2">
                <a href={`#${stage.section}`} className="font-medium text-text-strong hover:underline">{index + 1}. {stage.name}</a>
                <StatusPill kind={state.kind} label={state.label} />
              </div>
              <p className="mt-1 text-xs text-text-muted">{stage.detail}</p>
            </li>
          );
        })}
      </ol>
      {next ? (
        <p className="text-sm text-text-default">Next: <a href={`#${next.section}`} className="text-brand underline underline-offset-2">{next.name}</a></p>
      ) : (
        <p className="text-sm text-text-default">Released. <a href={`#${INTENT_SECTION.production}`} className="text-brand underline underline-offset-2">See how it does in production</a>.</p>
      )}
    </nav>
  );
}
