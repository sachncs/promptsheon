import { randomUUID } from 'node:crypto';
import type { Dataset, DatasetCase, EvalSuite, Manifest, MutationProposal } from '@promptsheon/shared';
import { actualFromTrace } from '../agents/evaluation/evaluation.js';
import type { ExecuteOptions, ExecutionTrace } from '../agents/executor/executor.js';
import type { EvalRunCanceller } from './background-eval-runs.js';
import type { PreconditionCheck } from './precondition-gate.js';
import { decodeExpected } from '../evaluation/expected.js';
import type {
  EvalSuiteRunInput,
  EvalSuiteRunResult,
  EvalSuiteRunResume,
  EvalSuiteRunStart,
  EvalTrial,
  RemainingTrials,
  SuiteRunRemainder,
} from './eval-suite-service.js';

/** Most cases one executed suite run may run; each case is a full agent execution. */
export const MAX_EXECUTED_CASES = 50;

/** Environment an evidence run executes in: never production. */
const EVIDENCE_ENVIRONMENT = 'dev';

/** Which side of a mutation proposal a run executes. */
export type ProposalSubject = 'candidate' | 'source';

/** The reads a subject run needs, each scoped to an organization. */
export interface SuiteSubjectStore {
  findProposalInOrg(id: string, organizationId: string): MutationProposal | null;
  findSuiteInOrg(id: string, organizationId: string): EvalSuite | null;
  findDatasetInOrg(id: string, organizationId: string): Dataset | null;
  findCasesInOrg(datasetId: string, organizationId: string): DatasetCase[] | null;
  /**
   * The manifest stored under `hash`, or null. Callers reach a hash only
   * through a proposal of their own organization.
   */
  resolveManifest(hash: string, organizationId: string): Promise<Manifest | null>;
}

/** Runs a manifest in-process; satisfied by `ManifestGraphExecutor`. */
export interface SubjectExecutor {
  execute(manifestHash: string, manifest: Manifest, options: ExecuteOptions): Promise<ExecutionTrace>;
}

/** Starts, or resumes, grading trials as a suite run; satisfied by `EvalSuiteService`. */
export interface SubjectSuiteGrader {
  start(suiteId: string, organizationId: string, input: EvalSuiteRunInput): EvalSuiteRunStart;
  resume(
    organizationId: string,
    suiteId: string,
    runId: string,
    resumer: EvalRunCanceller,
    remainingTrials: (remainder: SuiteRunRemainder) => Promise<RemainingTrials>,
  ): Promise<EvalSuiteRunResume>;
}

/** What to execute and grade. */
export interface SubjectRunRequest {
  suiteId: string;
  suiteVersionId?: string;
  k?: number;
  proposalId: string;
  subject: ProposalSubject;
  datasetId: string;
  /** The member who starts the run; only they or an admin may cancel it. */
  startedBy?: string;
}

/** Why a subject run cannot start, found before anything runs. */
type SubjectRunRefusal =
  | { kind: 'proposal-not-found' }
  | { kind: 'candidate-required' }
  | { kind: 'manifest-unavailable' }
  | { kind: 'dataset-not-found' }
  | { kind: 'dataset-mismatch' }
  | { kind: 'suite-mismatch' }
  | { kind: 'no-cases' }
  | { kind: 'too-many-cases' };

/** Why a subject run did not start, or the graded run. */
export type SubjectRunResult = EvalSuiteRunResult | SubjectRunRefusal;

/** Why a subject run did not start, or the run started in the background. */
export type SubjectRunStart = EvalSuiteRunStart | SubjectRunRefusal;

/**
 * Produces suite evidence about one side of a mutation proposal by
 * executing it, rather than grading outputs a caller supplies. Each case of
 * the dataset is run through the proposal's candidate or source manifest,
 * the traces are graded by the suite, and the run records the executed
 * manifest's hash and the dataset, so it can only ever stand as evidence
 * about that manifest on those cases.
 */
export class SuiteSubjectRunner {
  constructor(
    private readonly store: SuiteSubjectStore,
    private readonly executor: SubjectExecutor,
    private readonly suites: SubjectSuiteGrader,
    /** Runs the preconditions of the suite's capability before any case executes; without it none are checked. */
    private readonly preconditions?: PreconditionCheck,
  ) {}

  /** Executes and grades the run, waiting for its end; see {@link start}. */
  async run(request: SubjectRunRequest, organizationId: string): Promise<SubjectRunResult> {
    const started = await this.start(request, organizationId);
    return started.kind === 'started' ? started.done : started;
  }

  /**
   * Checks the proposal, suite and dataset belong together and the
   * capability's preconditions pass, then starts a suite run that executes
   * each case when it reaches it and grades the trace. Nothing executes
   * before every check passed.
   *
   * @throws PreconditionFailedError when a precondition of the suite's capability did not pass; nothing was recorded.
   * @throws as `EvalSuiteService.start`.
   */
  async start(request: SubjectRunRequest, organizationId: string): Promise<SubjectRunStart> {
    const proposal = this.store.findProposalInOrg(request.proposalId, organizationId);
    if (!proposal) return { kind: 'proposal-not-found' };
    const hash = request.subject === 'candidate' ? proposal.candidateHash : proposal.sourceHash;
    if (!hash) return { kind: 'candidate-required' };
    const manifest = await this.store.resolveManifest(hash, organizationId);
    if (!manifest) return { kind: 'manifest-unavailable' };
    const capabilityId = manifest.metadata['capabilityId'];

    const suite = this.store.findSuiteInOrg(request.suiteId, organizationId);
    if (!suite) return { kind: 'suite-not-found' };
    // Evidence about an agent comes only from its own capability's suite and cases.
    if (suite.capabilityId !== capabilityId) return { kind: 'suite-mismatch' };
    const dataset = this.store.findDatasetInOrg(request.datasetId, organizationId);
    if (!dataset) return { kind: 'dataset-not-found' };
    if (dataset.capabilityId !== capabilityId) return { kind: 'dataset-mismatch' };
    const cases = this.store.findCasesInOrg(dataset.id, organizationId) ?? [];
    if (cases.length === 0) return { kind: 'no-cases' };
    if (cases.length > MAX_EXECUTED_CASES) return { kind: 'too-many-cases' };
    await this.preconditions?.assertSatisfied({ organizationId, capabilityId: suite.capabilityId, actorId: request.startedBy ?? null });

    return this.suites.start(suite.id, organizationId, {
      trials: cases.map((testCase) => (signal: AbortSignal) => this.trialFor(testCase, hash, manifest, organizationId, signal)),
      subject: { hash, datasetId: dataset.id },
      plannedCaseIds: cases.map((testCase) => testCase.id),
      ...(request.suiteVersionId ? { suiteVersionId: request.suiteVersionId } : {}),
      ...(request.k !== undefined ? { k: request.k } : {}),
      ...(request.startedBy !== undefined ? { startedBy: request.startedBy } : {}),
    });
  }

  /**
   * Resumes an interrupted executed run of the suite from the cases it
   * graded, executing only the cases left, on the manifest it executed,
   * once the capability's preconditions pass; see `EvalSuiteService.resume`.
   *
   * @throws PreconditionFailedError when a precondition of the suite's capability did not pass; nothing executed.
   * @throws as `EvalSuiteService.resume`.
   */
  resume(suiteId: string, runId: string, resumer: EvalRunCanceller, organizationId: string): Promise<EvalSuiteRunResume> {
    return this.suites.resume(organizationId, suiteId, runId, resumer, (remainder) => this.remainingTrials(remainder, suiteId, organizationId, resumer.userId));
  }

  /**
   * The trials of the cases a run has left, executed on its manifest, or why
   * they cannot be. Read only once the run is known to be resumable, so the
   * preconditions run only for a run that would execute again.
   */
  private async remainingTrials(remainder: SuiteRunRemainder, suiteId: string, organizationId: string, actorId: string): Promise<RemainingTrials> {
    const suite = this.store.findSuiteInOrg(suiteId, organizationId);
    if (!suite) return { kind: 'unavailable', reason: 'the suite the run graded with no longer exists' };
    await this.preconditions?.assertSatisfied({ organizationId, capabilityId: suite.capabilityId, actorId });
    const { hash, datasetId } = remainder.subject;
    const manifest = await this.store.resolveManifest(hash, organizationId);
    if (!manifest) return { kind: 'unavailable', reason: 'the manifest the run executed can no longer be read' };
    const cases = this.store.findCasesInOrg(datasetId, organizationId);
    if (!cases) return { kind: 'unavailable', reason: 'the dataset the run executed no longer exists' };
    const byId = new Map(cases.map((testCase) => [testCase.id, testCase]));
    const remaining: DatasetCase[] = [];
    for (const caseId of remainder.caseIds) {
      // Cases are never edited, so a case still there is the one the run planned.
      const testCase = byId.get(caseId);
      if (!testCase) return { kind: 'unavailable', reason: `case ${caseId} the run had not graded was deleted from the dataset` };
      remaining.push(testCase);
    }
    return {
      kind: 'trials',
      trials: remaining.map((testCase) => (signal: AbortSignal) => this.trialFor(testCase, hash, manifest, organizationId, signal)),
    };
  }

  /**
   * Executes one case; a failed execution is a trial with no output, which
   * graders fail. `signal` stops the execution when the run is cancelled.
   */
  private async trialFor(testCase: DatasetCase, hash: string, manifest: Manifest, organizationId: string, signal: AbortSignal): Promise<EvalTrial> {
    const reference = referenceOf(testCase.expected);
    const base: EvalTrial = { caseId: testCase.id, output: '', ...(reference !== undefined ? { referenceTranscript: reference } : {}) };
    let inputs: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(testCase.inputs);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return base;
      inputs = Object.fromEntries(Object.entries(parsed));
    } catch {
      return base;
    }
    let trace: ExecutionTrace;
    try {
      trace = await this.executor.execute(hash, manifest, {
        executionId: randomUUID(),
        inputs,
        environment: EVIDENCE_ENVIRONMENT,
        organizationId,
        signal,
      });
    } catch {
      return base;
    }
    if (trace.status !== 'completed') return base;
    const actual = actualFromTrace(trace);
    return { ...base, output: actual.output, transcript: actual.output, toolCalls: actual.toolCalls };
  }
}

/** A case's expected answer as a reference transcript, when it is plain text. */
export function referenceOf(expected: string): string | undefined {
  const decoded = decodeExpected(expected);
  return typeof decoded === 'string' ? decoded : undefined;
}
