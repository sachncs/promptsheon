import { randomUUID } from 'node:crypto';
import { confirmationGaps, hashIntentSpec, IntentSpecSchema, type IntentConfirmationGap, type IntentPlan, type IntentSpec } from '@promptsheon/shared';
import type { ElicitationRound, IntentAnswer } from '../agents/intent/elicitation.js';
import type { Intent, IntentRepo, IntentVersion, IntentVersionCause, StoredIntentPlan } from '../repos/intent.js';

/** The elicitation rounds the service drives; {@link IntentElicitationAgent} in production. */
export interface IntentElicitor {
  elicit(organizationId: string, request: string): Promise<ElicitationRound>;
  refine(organizationId: string, previous: IntentSpec, answers: readonly IntentAnswer[]): Promise<ElicitationRound>;
}

/** Plans the agents for a confirmed intent version; {@link IntentPlanner} in production. */
export interface IntentPlannerPort {
  plan(organizationId: string, intent: { id: string; seq: number; spec: IntentSpec }): Promise<IntentPlan>;
}

/**
 * The newest plan of an intent. `current` is false when the intent's
 * confirmed version has moved on since, so the plan must be made again.
 */
export interface IntentPlanView extends StoredIntentPlan {
  current: boolean;
}

/** How the user judged one proposed example. */
export type ExampleDecision =
  | { decision: 'accept' }
  | { decision: 'reject' }
  | { decision: 'correct'; correction: string };

/** An intent with what still blocks confirming its current version. */
export interface IntentView extends Intent {
  gaps: IntentConfirmationGap[];
}

/** The intent, workspace or example does not exist in the caller's organization. */
export class IntentNotFoundError extends Error {
  constructor(what: string) {
    super(`${what} not found`);
    this.name = 'IntentNotFoundError';
  }
}

/** The intent changed after the version the caller acted on; reload and retry. */
export class IntentConflictError extends Error {
  constructor(readonly headSeq: number) {
    super(`the intent changed: its current version is ${headSeq}`);
    this.name = 'IntentConflictError';
  }
}

/** Confirmation was asked of a version that still has open gaps. */
export class IntentNotConfirmableError extends Error {
  constructor(readonly gaps: IntentConfirmationGap[]) {
    super(`the intent cannot be confirmed yet: ${gaps.map((gap) => ('id' in gap ? `${gap.kind} ${gap.id}` : gap.kind)).join(', ')}`);
    this.name = 'IntentNotConfirmableError';
  }
}

/** Planning was asked of an intent with no confirmed version, or of a version other than the confirmed one. */
export class IntentNotConfirmedError extends Error {
  constructor(readonly confirmedSeq: number | null) {
    super(confirmedSeq === null ? 'the intent has no confirmed version to plan' : `only the confirmed version ${confirmedSeq} can be planned`);
    this.name = 'IntentNotConfirmedError';
  }
}

/** Dependencies of {@link IntentService}. */
export interface IntentServiceDeps {
  repo: IntentRepo;
  elicitor: IntentElicitor;
  planner: IntentPlannerPort;
  /** Whether a workspace belongs to an organization. */
  workspaceInOrg(workspaceId: string, organizationId: string): boolean;
  now?: () => Date;
}

/**
 * The workflow from a request to a confirmed intent: draft it, answer its
 * questions, review its examples, confirm it. Every step makes a new version
 * from the version the caller saw, so a step taken on a stale view fails with
 * {@link IntentConflictError} instead of overwriting someone else's change.
 */
export class IntentService {
  private readonly now: () => Date;

  constructor(private readonly deps: IntentServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /** Draft an intent from a request in one of the organization's workspaces. */
  async create(organizationId: string, workspaceId: string, userId: string, request: string): Promise<IntentView> {
    if (!this.deps.workspaceInOrg(workspaceId, organizationId)) throw new IntentNotFoundError('workspace');
    const round = await this.deps.elicitor.elicit(organizationId, request);
    const createdAt = this.now().toISOString();
    const intent = this.deps.repo.create(
      { id: randomUUID(), orgId: organizationId, workspaceId, request: request.trim(), createdBy: userId, createdAt },
      this.version(round, 'elicited', userId, createdAt),
    );
    return withGaps(intent);
  }

  /** Fold answers to the questions of version `fromSeq` into a new version. */
  async answer(organizationId: string, id: string, userId: string, fromSeq: number, answers: readonly IntentAnswer[]): Promise<IntentView> {
    const intent = this.requireAt(organizationId, id, fromSeq);
    const round = await this.deps.elicitor.refine(organizationId, intent.head.spec, answers);
    return this.append(intent, fromSeq, this.version(round, 'answered', userId, this.now().toISOString()));
  }

  /** Record the user's judgement of one example of version `fromSeq`. */
  reviewExample(organizationId: string, id: string, userId: string, fromSeq: number, exampleId: string, review: ExampleDecision): IntentView {
    const intent = this.requireAt(organizationId, id, fromSeq);
    const { spec } = intent.head;
    if (!spec.examples.some((example) => example.id === exampleId)) throw new IntentNotFoundError('example');
    const reviewed = IntentSpecSchema.parse({
      ...spec,
      examples: spec.examples.map((example) => {
        if (example.id !== exampleId) return example;
        if (review.decision === 'correct') return { ...example, status: 'corrected', correction: review.correction };
        return { ...example, status: review.decision === 'accept' ? 'accepted' : 'rejected', correction: '' };
      }),
    });
    const hash = hashIntentSpec(reviewed);
    if (hash === intent.head.hash) return withGaps(intent);
    return this.append(intent, fromSeq, {
      hash,
      spec: reviewed,
      restatement: intent.head.restatement,
      questions: intent.head.questions,
      cause: 'example-reviewed',
      createdBy: userId,
      createdAt: this.now().toISOString(),
    });
  }

  /** Confirm version `seq` for building; it must be the current version and have no gaps. */
  confirm(organizationId: string, id: string, seq: number): IntentView {
    const intent = this.requireAt(organizationId, id, seq);
    const gaps = confirmationGaps(intent.head.spec);
    if (gaps.length > 0) throw new IntentNotConfirmableError(gaps);
    const confirmed = this.deps.repo.confirm(id, organizationId, seq, this.now().toISOString());
    if (!confirmed) throw new IntentConflictError(this.requireInOrg(organizationId, id).head.seq);
    return withGaps(confirmed);
  }

  /**
   * Plan the agents for confirmed version `seq` and store the plan against
   * that version. Planning the same version again replaces its plan.
   */
  async plan(organizationId: string, id: string, userId: string, seq: number): Promise<IntentPlanView> {
    const intent = this.requireInOrg(organizationId, id);
    if (intent.confirmedSeq === null || intent.confirmedSeq !== seq) throw new IntentNotConfirmedError(intent.confirmedSeq);
    const version = intent.head.seq === seq ? intent.head : this.deps.repo.versionsInOrg(id, organizationId).find((candidate) => candidate.seq === seq);
    if (!version) throw new IntentNotFoundError('intent version');
    const plan = await this.deps.planner.plan(organizationId, { id, seq, spec: version.spec });
    const stored = this.deps.repo.savePlan(organizationId, plan, userId, this.now().toISOString());
    return { ...stored, current: this.isCurrent(id, organizationId, stored) };
  }

  /** The newest plan of the organization's intent, or null when it was never planned. */
  latestPlan(organizationId: string, id: string): IntentPlanView | null {
    this.requireInOrg(organizationId, id);
    const stored = this.deps.repo.latestPlanInOrg(id, organizationId);
    return stored ? { ...stored, current: this.isCurrent(id, organizationId, stored) } : null;
  }

  /** The organization's intent with what still blocks confirming it. */
  get(organizationId: string, id: string): IntentView {
    return withGaps(this.requireInOrg(organizationId, id));
  }

  /** The organization's intents in a workspace, newest first. */
  list(organizationId: string, workspaceId: string, limit: number): IntentView[] {
    return this.deps.repo.listInWorkspace(organizationId, workspaceId, limit).map(withGaps);
  }

  /** Every version of the organization's intent, oldest first. */
  versions(organizationId: string, id: string): IntentVersion[] {
    this.requireInOrg(organizationId, id);
    return this.deps.repo.versionsInOrg(id, organizationId);
  }

  private isCurrent(id: string, organizationId: string, stored: StoredIntentPlan): boolean {
    return this.requireInOrg(organizationId, id).confirmedSeq === stored.plan.intentSeq;
  }

  private version(round: ElicitationRound, cause: IntentVersionCause, userId: string, createdAt: string) {
    return {
      hash: hashIntentSpec(round.spec),
      spec: round.spec,
      restatement: round.restatement,
      questions: round.questions,
      cause,
      createdBy: userId,
      createdAt,
    };
  }

  private append(intent: Intent, fromSeq: number, version: Omit<IntentVersion, 'seq'>): IntentView {
    const appended = this.deps.repo.appendVersion(intent.id, intent.orgId, fromSeq, version);
    if (!appended) throw new IntentConflictError(this.requireInOrg(intent.orgId, intent.id).head.seq);
    return withGaps(appended);
  }

  private requireInOrg(organizationId: string, id: string): Intent {
    const intent = this.deps.repo.findByIdInOrg(id, organizationId);
    if (!intent) throw new IntentNotFoundError('intent');
    return intent;
  }

  private requireAt(organizationId: string, id: string, seq: number): Intent {
    const intent = this.requireInOrg(organizationId, id);
    if (intent.head.seq !== seq) throw new IntentConflictError(intent.head.seq);
    return intent;
  }
}

function withGaps(intent: Intent): IntentView {
  return { ...intent, gaps: confirmationGaps(intent.head.spec) };
}
