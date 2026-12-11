import { describe, expect, it, vi } from 'vitest';
import type { EvalSuiteRun, MutationProposal } from '@promptsheon/shared';
import { MutationEvaluationService, type MutationEvaluationEvidenceStore } from '../src/application/mutation-evaluation-service.js';
import type { MutationProposalRepo } from '../src/repos/mutation-proposal.js';

const proposal = {
  id: 'proposal-1',
  organizationId: 'org-1',
  sourceHash: 'source-1',
  candidateHash: 'candidate-1',
  status: 'proposed',
} as MutationProposal;

const executed = (id: string, subjectHash: string | null, overrides: Partial<EvalSuiteRun> = {}) => ({
  id,
  suiteVersionId: 'version-1',
  status: 'completed',
  passed: true,
  rawScore: 0.93,
  subjectHash,
  datasetId: 'dataset-1',
  ...overrides,
}) as EvalSuiteRun;

const candidateRun = executed('run-candidate', 'candidate-1');
const baselineRun = executed('run-baseline', 'source-1', { rawScore: 0.81, passed: false });

function serviceWith(runs: EvalSuiteRun[], recorded: Partial<MutationProposal> = { evaluationRunId: 'run-candidate' }) {
  const proposals = {
    findInOrg: vi.fn(() => proposal),
    recordEvaluation: vi.fn(() => ({ ...proposal, evaluationStatus: 'passed', ...recorded })),
  } as unknown as MutationProposalRepo;
  const evidence = {
    findRunInOrg: vi.fn((id: string) => runs.find((run) => run.id === id) ?? null),
    findVersionByIdInOrg: vi.fn(() => ({ passThreshold: 0.9 })),
  } as unknown as MutationEvaluationEvidenceStore;
  return { proposals, service: new MutationEvaluationService(proposals, evidence) };
}

const attach = (evaluationRunId = 'run-candidate', baselineRunId = 'run-baseline') =>
  ({ proposalId: 'proposal-1', organizationId: 'org-1', evaluationRunId, baselineRunId });

describe('MutationEvaluationService', () => {
  it('records the measured scores of the candidate and source runs at the suite threshold', () => {
    const { proposals, service } = serviceWith([candidateRun, baselineRun]);

    expect(service.attach(attach())).toMatchObject({ kind: 'success' });
    expect(proposals.recordEvaluation).toHaveBeenCalledWith({
      id: 'proposal-1',
      organizationId: 'org-1',
      baselineScore: 0.81,
      candidateScore: 0.93,
      passThreshold: 0.9,
      evaluationRunId: 'run-candidate',
      baselineRunId: 'run-baseline',
    });
  });

  it('fails closed when the candidate run did not pass', () => {
    const { proposals, service } = serviceWith([{ ...candidateRun, passed: false }, baselineRun]);
    expect(service.attach(attach())).toEqual({ kind: 'run-failed' });
    expect(proposals.recordEvaluation).not.toHaveBeenCalled();
  });

  it('refuses a run graded from caller-supplied trials, or executed on another agent', () => {
    const external = executed('run-external', null);
    const other = executed('run-other', 'someone-else');
    const { proposals, service } = serviceWith([external, other, baselineRun]);
    expect(service.attach(attach('run-external'))).toEqual({ kind: 'run-not-candidate' });
    expect(service.attach(attach('run-other'))).toEqual({ kind: 'run-not-candidate' });
    expect(proposals.recordEvaluation).not.toHaveBeenCalled();
  });

  it('refuses a baseline that was not executed on the proposal\'s source', () => {
    const { proposals, service } = serviceWith([candidateRun, executed('run-other', 'someone-else'), executed('run-external', null)]);
    expect(service.attach(attach('run-candidate', 'run-other'))).toEqual({ kind: 'baseline-not-source' });
    expect(service.attach(attach('run-candidate', 'run-external'))).toEqual({ kind: 'baseline-not-source' });
    // The candidate run cannot be its own baseline either.
    expect(service.attach(attach('run-candidate', 'run-candidate'))).toEqual({ kind: 'baseline-not-source' });
    expect(proposals.recordEvaluation).not.toHaveBeenCalled();
  });

  it('refuses runs on different suite versions or different cases', () => {
    const otherVersion = executed('run-v2', 'source-1', { suiteVersionId: 'version-2' });
    const otherCases = executed('run-d2', 'source-1', { datasetId: 'dataset-2' });
    const { proposals, service } = serviceWith([candidateRun, otherVersion, otherCases]);
    expect(service.attach(attach('run-candidate', 'run-v2'))).toEqual({ kind: 'runs-not-comparable' });
    expect(service.attach(attach('run-candidate', 'run-d2'))).toEqual({ kind: 'runs-not-comparable' });
    expect(proposals.recordEvaluation).not.toHaveBeenCalled();
  });

  it('refuses an unfinished baseline run', () => {
    const { service } = serviceWith([candidateRun, { ...baselineRun, status: 'running' }]);
    expect(service.attach(attach())).toEqual({ kind: 'run-not-complete' });
  });

  it('does not report success when a concurrent state change prevents attachment', () => {
    const { service } = serviceWith([candidateRun, baselineRun], { evaluationStatus: 'pending', evaluationRunId: null });
    expect(service.attach(attach())).toEqual({ kind: 'proposal-not-pending' });
  });
});
