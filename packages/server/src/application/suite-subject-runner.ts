import { randomUUID } from 'node:crypto';
import type { Dataset, DatasetCase, EvalSuite, Manifest, MutationProposal } from '@promptsheon/shared';
import { actualFromTrace } from '../agents/evaluation/evaluation.js';
import type { ExecuteOptions, ExecutionTrace } from '../agents/executor/executor.js';
import type { EvalSuiteRunInput, EvalSuiteRunResult, EvalTrial } from './eval-suite-service.js';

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

/** Grades trials as a suite run; satisfied by `EvalSuiteService`. */
export interface SubjectSuiteGrader {
  run(suiteId: string, organizationId: string, input: EvalSuiteRunInput): Promise<EvalSuiteRunResult>;
}

/** What to execute and grade. */
export interface SubjectRunRequest {
  suiteId: string;
  suiteVersionId?: string;
  k?: number;
  proposalId: string;
  subject: ProposalSubject;
  datasetId: string;
}

/** Why a subject run did not start, or the graded run. */
export type SubjectRunResult =
  | EvalSuiteRunResult
  | { kind: 'proposal-not-found' }
  | { kind: 'candidate-required' }
  | { kind: 'manifest-unavailable' }
  | { kind: 'dataset-not-found' }
  | { kind: 'dataset-mismatch' }
  | { kind: 'suite-mismatch' }
  | { kind: 'no-cases' }
  | { kind: 'too-many-cases' };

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
  ) {}

  async run(request: SubjectRunRequest, organizationId: string): Promise<SubjectRunResult> {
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

    const trials: EvalTrial[] = [];
    for (const testCase of cases) trials.push(await this.trialFor(testCase, hash, manifest, organizationId));
    return this.suites.run(suite.id, organizationId, {
      trials,
      subject: { hash, datasetId: dataset.id },
      ...(request.suiteVersionId ? { suiteVersionId: request.suiteVersionId } : {}),
      ...(request.k !== undefined ? { k: request.k } : {}),
    });
  }

  /** Executes one case; a failed execution is a trial with no output, which graders fail. */
  private async trialFor(testCase: DatasetCase, hash: string, manifest: Manifest, organizationId: string): Promise<EvalTrial> {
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
function referenceOf(expected: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(expected);
    return typeof parsed === 'string' ? parsed : undefined;
  } catch {
    return undefined;
  }
}
