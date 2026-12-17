import type { Dataset, DatasetCase, EvalRun, Release } from '@promptsheon/shared';
import { actualFromTrace, type CaseResult } from '../agents/evaluation/evaluation.js';
import type { CanaryLiveScore, LiveOutcome } from '../repos/canary-live-score.js';
import { releaseScorerOf, type ReleaseScorerFor } from './release-evaluation-runner.js';
import type { LiveRunScorer, SampledLiveRun } from './execution-service.js';

/**
 * Scorers that compare an answer with a reference answer and cannot judge
 * one without it. A live run is scored by them only when a dataset case of
 * its capability has the very same inputs.
 */
const REFERENCE_SCORERS: ReadonlySet<string> = new Set(['deterministic']);

/** What the scoring reads and writes. */
export interface CanaryLiveScoringDeps {
  releases: { findByIdInOrg(releaseId: string, organizationId: string): Release | null };
  datasets: {
    findByCapabilityIdInOrg(capabilityId: string, organizationId: string): Dataset[];
    findCasesInOrg(datasetId: string, organizationId: string): DatasetCase[] | null;
  };
  scores: { record(input: Omit<CanaryLiveScore, 'id'>): unknown };
  /**
   * The release's scorers for one organization, whose judge model calls go
   * through the provider path and spend gate and are booked on the cost
   * ledger, as a release evaluation's are; a call the organization's cost
   * cap refuses leaves the sample `error`.
   */
  scorerFor: ReleaseScorerFor;
  logger: { warn(data: Record<string, unknown>, message: string): void };
  now?: () => Date;
}

/**
 * Scores the live runs drawn into a canary's sample (see `liveSampleOf`)
 * with the scorers the served release is evaluated by, and records each
 * score for the canary's live-traffic comparison.
 *
 * A run that failed is scored `fail` without a model call. A completed run
 * is scored as one evaluation case: its inputs, its answer and trajectory,
 * and as reference the expected answer of a dataset case of its capability
 * with the same inputs, when there is one. Without a reference, a judged
 * scorer judges the answer on the inputs (and the intent, for an agent an
 * intent built) alone, which it does for both arms alike; a reference
 * scorer such as `deterministic` cannot, and the sample is `unscored`.
 */
export class CanaryLiveScoring implements LiveRunScorer {
  constructor(private readonly deps: CanaryLiveScoringDeps) {}

  async score(run: SampledLiveRun): Promise<void> {
    try {
      const scored = await this.scoreRun(run);
      this.deps.scores.record({
        organizationId: run.organizationId,
        canaryReleaseId: run.sample.canaryReleaseId,
        releaseId: run.servedReleaseId,
        arm: run.sample.arm,
        executionJobId: run.executionJobId,
        ...scored,
        scoredAt: (this.deps.now?.() ?? new Date()).toISOString(),
      });
    } catch (error) {
      // A sample that cannot be scored is only missing evidence; the run it samples has already ended.
      this.deps.logger.warn({ err: error, executionJobId: run.executionJobId, canaryReleaseId: run.sample.canaryReleaseId }, 'a sampled live run could not be scored');
    }
  }

  private async scoreRun(run: SampledLiveRun): Promise<{ scorer: string; outcome: LiveOutcome; reason: string; costUsd: number }> {
    const scorer = releaseScorerOf(run.manifest);
    if (run.trace.status !== 'completed') {
      return { scorer, outcome: 'fail', reason: `the run ${run.trace.status}: ${run.trace.error ?? 'no error recorded'}`, costUsd: 0 };
    }
    const reference = this.referenceFor(run);
    if (!reference && REFERENCE_SCORERS.has(scorer)) {
      return { scorer, outcome: 'unscored', reason: `scorer '${scorer}' needs a reference answer, and no dataset case has these inputs`, costUsd: 0 };
    }
    let costUsd = 0;
    const caseScorer = this.deps.scorerFor(run.organizationId, (spent) => { costUsd += spent; });
    if (!caseScorer.listEvaluators().includes(scorer)) {
      return { scorer, outcome: 'unscored', reason: `the release names unknown scorer '${scorer}'`, costUsd: 0 };
    }
    const liveCase: DatasetCase = {
      id: reference?.id ?? `live:${run.executionJobId}`,
      datasetId: reference?.datasetId ?? '',
      seq: 0,
      inputs: JSON.stringify(run.inputs),
      expected: reference?.expected ?? '',
      description: 'a sampled live run',
    };
    let result: CaseResult | undefined;
    await caseScorer.runEval(evalRunOf(run, scorer), [liveCase], async () => actualFromTrace(run.trace), undefined, run.manifest, (caseResult) => {
      result = caseResult;
    });
    if (!result) throw new Error('the scorer reported no result');
    return { scorer, outcome: result.outcome, reason: result.error, costUsd };
  }

  /** A dataset case of the served release's capability with the run's very inputs, or null. */
  private referenceFor(run: SampledLiveRun): DatasetCase | null {
    const release = this.deps.releases.findByIdInOrg(run.servedReleaseId, run.organizationId);
    if (!release) return null;
    const wanted = canonicalJson(run.inputs);
    for (const dataset of this.deps.datasets.findByCapabilityIdInOrg(release.capabilityId, run.organizationId)) {
      for (const candidate of this.deps.datasets.findCasesInOrg(dataset.id, run.organizationId) ?? []) {
        if (sameInputs(candidate.inputs, wanted)) return candidate;
      }
    }
    return null;
  }
}

/** The evaluation run one live sample is scored as; it is never stored. */
function evalRunOf(run: SampledLiveRun, scorer: string): EvalRun {
  return {
    id: `live:${run.executionJobId}`,
    releaseId: run.servedReleaseId,
    datasetId: '',
    source: 'release',
    scorer,
    score: 0,
    passed: 0,
    failed: 0,
    total: 1,
    status: 'running',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    startedBy: null,
    error: null,
  };
}

function sameInputs(raw: string, wanted: string): boolean {
  try {
    return canonicalJson(JSON.parse(raw)) === wanted;
  } catch {
    return false;
  }
}

/** JSON with object keys sorted, so inputs written in any key order compare equal. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}
