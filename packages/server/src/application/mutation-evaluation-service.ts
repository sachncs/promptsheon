import { assessJudgeCalibration, usesModelJudge, type MutationProposal, type EvalSuiteRun, type EvalSuiteVersion } from '@promptsheon/shared';
import type { JudgeCalibrationSource } from './eval-suite-service.js';
import type { MutationProposalRepo } from '../repos/mutation-proposal.js';

/** Minimal read port for durable suite evidence used by proposal review. */
export interface MutationEvaluationEvidenceStore {
  findRunInOrg(id: string, organizationId: string): EvalSuiteRun | null;
  findVersionByIdInOrg(id: string, organizationId: string): EvalSuiteVersion | null;
}

/**
 * Why evaluation evidence could not be attached to a mutation proposal: the
 * proposal does not exist, has no candidate or is no longer pending; a run is
 * missing, unfinished or failed; or the runs are not evidence about this
 * proposal's candidate and source on the same suite version and cases.
 */
export type MutationEvaluationAttachResult =
  | { kind: 'proposal-not-found' }
  | { kind: 'candidate-required' }
  | { kind: 'proposal-not-pending' }
  | { kind: 'run-not-found' }
  | { kind: 'run-not-complete' }
  | { kind: 'run-failed' }
  | { kind: 'run-not-candidate' }
  | { kind: 'baseline-not-source' }
  | { kind: 'runs-not-comparable' }
  | { kind: 'judge-uncalibrated' }
  | { kind: 'version-not-found' }
  | { kind: 'success'; proposal: MutationProposal };

/**
 * Attaches evaluation evidence to a mutation proposal: a passing suite run
 * the product executed on the proposal's candidate, and a run of the same
 * suite version on the same cases executed on its source. Both scores are
 * measured, so a caller can neither borrow another agent's run nor state
 * the baseline it is compared against.
 */
export class MutationEvaluationService {
  constructor(
    private readonly proposals: MutationProposalRepo,
    private readonly evidence: MutationEvaluationEvidenceStore,
    private readonly calibration?: JudgeCalibrationSource,
  ) {}

  attach(input: {
    proposalId: string;
    organizationId: string;
    evaluationRunId: string;
    baselineRunId: string;
  }): MutationEvaluationAttachResult {
    const proposal = this.proposals.findInOrg(input.proposalId, input.organizationId);
    if (!proposal) return { kind: 'proposal-not-found' };
    if (!proposal.candidateHash) return { kind: 'candidate-required' };
    if (proposal.status !== 'proposed') return { kind: 'proposal-not-pending' };

    const run = this.evidence.findRunInOrg(input.evaluationRunId, input.organizationId);
    if (!run) return { kind: 'run-not-found' };
    if (run.status !== 'completed') return { kind: 'run-not-complete' };
    if (!run.passed) return { kind: 'run-failed' };
    if (run.subjectHash === null || run.subjectHash !== proposal.candidateHash) return { kind: 'run-not-candidate' };

    const baseline = this.evidence.findRunInOrg(input.baselineRunId, input.organizationId);
    if (!baseline) return { kind: 'run-not-found' };
    if (baseline.status !== 'completed') return { kind: 'run-not-complete' };
    if (baseline.subjectHash === null || baseline.subjectHash !== proposal.sourceHash) return { kind: 'baseline-not-source' };
    if (baseline.suiteVersionId !== run.suiteVersionId || baseline.datasetId !== run.datasetId) return { kind: 'runs-not-comparable' };

    const version = this.evidence.findVersionByIdInOrg(run.suiteVersionId, input.organizationId);
    if (!version) return { kind: 'version-not-found' };
    // A model judge's pass is evidence only once its verdicts are shown to agree with people's.
    if (usesModelJudge(version.graderConfig)
      && assessJudgeCalibration(this.calibration?.labelledTrialsInOrg(run.suiteId, input.organizationId) ?? []).status !== 'calibrated') {
      return { kind: 'judge-uncalibrated' };
    }

    const updated = this.proposals.recordEvaluation({
      id: proposal.id,
      organizationId: input.organizationId,
      baselineScore: baseline.rawScore,
      candidateScore: run.rawScore,
      passThreshold: version.passThreshold,
      evaluationRunId: run.id,
      baselineRunId: baseline.id,
    });
    if (!updated) return { kind: 'proposal-not-found' };
    if (updated.evaluationRunId !== run.id) return { kind: 'proposal-not-pending' };
    return { kind: 'success', proposal: updated };
  }
}
