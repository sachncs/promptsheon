import {
  DEFAULT_CANARY_LIVE_SAMPLE_RATE,
  DEFAULT_REGRESSION_TEST,
  pairedRegressionTest,
  sequentialRegressionTest,
  type EvalRun,
  type Release,
  type PairedResult,
  type RegressionTestOptions,
  type SequentialResult,
} from '@promptsheon/shared';
import type { EvalRepo } from '../repos/eval.js';
import type { ReleaseRepo } from '../repos/release.js';
import type { AuditChain } from '../audit/chain.js';
import type { CanaryLiveScore } from '../repos/canary-live-score.js';
import { compareLiveTraffic, describeLiveComparison, type LiveTrafficComparison } from './canary-live-traffic.js';
import { assessEvaluationHistory, measuredRun, MINIMUM_RELEASE_EVALUATION_SCORE, noEvidenceWithinWindow, runsWithinWindow } from './release-evaluation.js';

/**
 * Result of assessing one release for automatic rollback. `rollback_failed`
 * means a regression was found and the rollback was attempted but did not
 * commit, so the regressed release is still serving.
 */
export interface CanaryAssessment {
  action: 'no_action' | 'rolled_back' | 'rollback_failed';
  reason: string;
  releaseId: string;
  targetReleaseId?: string;
  evaluationId?: string;
  /** How the canary's cases compare with the release it would replace, when both were evaluated. */
  comparison?: CanaryComparison;
  /** How the canary's sampled live runs compare with its stable release's in the same segment, when live scores are read. */
  live?: CanaryLiveComparison;
}

/**
 * A canary's sampled live runs compared with its stable release's runs for
 * requests in the canary's segment, within the canary's window (all of them
 * without one); see {@link compareLiveTraffic} for the decision rule.
 */
export interface CanaryLiveComparison extends LiveTrafficComparison {
  canaryReleaseId: string;
  /** The share of runs sampled: the canary rule's rate, or the default. */
  sampleRate: number;
  windowSeconds: number | null;
  /** The comparison in one line, as a rollback it causes states it. */
  evidence: string;
}

/** Reads the scores of a canary's sampled live runs; satisfied by `CanaryLiveScoreRepo`. */
export interface CanaryLiveScores {
  listForCanaryInOrg(canaryReleaseId: string, organizationId: string, since: string | null): Array<Pick<CanaryLiveScore, 'arm' | 'outcome' | 'costUsd'>>;
}

/** A canary's graded cases tested against those of the active release it would replace. */
export interface CanaryComparison {
  baselineReleaseId: string;
  /** Pass rate of the active release, smoothed for its finite sample. */
  baselinePassRate: number;
  /** The canary's graded cases on datasets both releases were evaluated on: the sample the tests read. */
  samples: number;
  /** Wald's sequential test over the canary's case outcomes; decides the rollback. */
  sequential: SequentialResult;
  /** Exact McNemar test over cases both releases graded; reported as evidence. */
  paired: PairedResult;
}

/**
 * How a live release stands by the rule the rollback monitor applies.
 * - `unknown`: not a live release of the organization, or no finished evaluation to judge yet
 *   (with a canary window, none that finished within it).
 * - `failing`: its newest evaluation failed or scored below the floor.
 * - `regressed`: it cleared the floor, but its cases regressed from the active release's
 *   (`comparison`), or its live runs regressed from its stable release's in its segment
 *   (`live`; then `run` is its newest finished evaluation, or null when it has none yet).
 * - `healthy`: it cleared the floor and, when compared, did not regress.
 */
export type CanaryHealth =
  | { status: 'unknown'; reason: string }
  | { status: 'failing'; release: Release; run: EvalRun }
  | { status: 'regressed'; release: Release; run: EvalRun | null; comparison?: CanaryComparison; live?: CanaryLiveComparison; evidence: string }
  | { status: 'healthy'; release: Release; run: EvalRun; reason: string; comparison?: CanaryComparison; live?: CanaryLiveComparison };

/**
 * `release_transitions.actor_id` references `users.id`, and automation has no
 * user row of its own, so rollbacks are attributed to the seeded system actor.
 * The real initiator is kept in the transition reason and the audit entry.
 */
const SYSTEM_ACTOR_ID = 'api';

/**
 * Applies the shared evaluation rule to canary and active releases and rolls
 * back on a regression. Judging uses {@link assessEvaluationHistory}, the same
 * rule the promotion gate uses. A canary that clears that floor is also
 * tested case by case against the active release it would replace, and
 * rolled back when the sequential test finds it regressed.
 *
 * A release whose canary rule sets a window is judged only on its runs that
 * finished within that window (see {@link runsWithinWindow}); with none, it is
 * left alone and the assessment says so. The active release it is compared
 * with is judged on its newest finished runs, whatever their age.
 *
 * Given its live scores, a canary is also judged on live traffic: its
 * sampled live runs against its stable release's runs for requests in the
 * canary's segment, within the window (see {@link compareLiveTraffic}). A
 * live regression rolls it back as an evaluation regression does, even
 * before any evaluation of it finished; a failing evaluation is still
 * reported first.
 */
export class CanaryRollbackService {
  constructor(
    private readonly releases: ReleaseRepo,
    private readonly evaluations: EvalRepo,
    private readonly audit: AuditChain,
    private readonly minimumScore = MINIMUM_RELEASE_EVALUATION_SCORE,
    private readonly regressionTest: RegressionTestOptions = DEFAULT_REGRESSION_TEST,
    /** The current time in epoch milliseconds, against which canary windows are measured. */
    private readonly now: () => number = Date.now,
    /** The scores of canaries' sampled live runs; without them canaries are judged on evaluations alone. */
    private readonly liveScores?: CanaryLiveScores,
  ) {}

  /**
   * Assess one release and roll it back when its newest completed evaluation
   * regressed. Never throws for a rollback that fails: the failure is
   * reported as `no_action` so one bad release cannot stop a caller that is
   * sweeping many of them.
   */
  assess(releaseId: string, organizationId: string, actorId: string): CanaryAssessment {
    const health = this.inspect(releaseId, organizationId);
    switch (health.status) {
      case 'unknown':
        return { action: 'no_action', reason: health.reason, releaseId };
      case 'healthy':
        return {
          action: 'no_action', reason: health.reason, releaseId, evaluationId: health.run.id,
          ...(health.comparison ? { comparison: health.comparison } : {}),
          ...(health.live ? { live: health.live } : {}),
        };
      case 'failing':
        return this.rollBack(health.release, health.run, organizationId, actorId, {
          transitionReason: `automatic rollback by ${actorId}: evaluation ${health.run.id} ${health.run.status} with score ${health.run.score}`,
          reason: 'evaluation quality regression exceeded the configured floor',
        });
      case 'regressed':
        return this.rollBack(health.release, health.run, organizationId, actorId, {
          transitionReason: `automatic rollback by ${actorId}: ${health.evidence}`,
          reason: health.comparison
            ? `canary regressed from the active release: ${health.evidence}`
            : `canary regressed from its stable release on live traffic: ${health.evidence}`,
          ...(health.comparison ? { comparison: health.comparison } : {}),
          ...(health.live ? { live: health.live } : {}),
        });
    }
  }

  /**
   * Judges a canary or active release by the same rule {@link assess} rolls
   * back on, without changing anything: whether its evaluation is failing,
   * its cases regressed from the active release's, it is healthy, or there
   * is not yet enough evidence to tell.
   */
  inspect(releaseId: string, organizationId: string): CanaryHealth {
    const release = this.releases.findByIdInOrg(releaseId, organizationId);
    if (!release) return { status: 'unknown', reason: 'release not found' };
    if (release.status !== 'canary' && release.status !== 'active') {
      return { status: 'unknown', reason: `release is ${release.status}` };
    }
    const health = this.evaluationHealth(release, organizationId);
    if (health.status === 'failing' || health.status === 'regressed') return health;
    const live = release.status === 'canary' ? this.liveOf(release, organizationId) : null;
    if (live?.decision === 'regressed') {
      return { status: 'regressed', release, run: health.status === 'healthy' ? health.run : null, live, evidence: live.evidence };
    }
    return live && health.status === 'healthy' ? { ...health, live } : health;
  }

  /**
   * The organization's release's live-traffic comparison as the monitor
   * reads it, or null when the release is not the organization's or live
   * scores are not read.
   */
  liveComparison(releaseId: string, organizationId: string): CanaryLiveComparison | null {
    const release = this.releases.findByIdInOrg(releaseId, organizationId);
    return release ? this.liveOf(release, organizationId) : null;
  }

  /** The release's sampled live runs within its window, compared; null when live scores are not read. */
  private liveOf(release: Release, organizationId: string): CanaryLiveComparison | null {
    if (!this.liveScores) return null;
    const windowSeconds = release.canaryWindowSeconds ?? null;
    const since = windowSeconds === null ? null : new Date(this.now() - windowSeconds * 1000).toISOString();
    const comparison = compareLiveTraffic(this.liveScores.listForCanaryInOrg(release.id, organizationId, since), this.regressionTest);
    return {
      canaryReleaseId: release.id,
      sampleRate: release.canaryLiveSampleRate ?? DEFAULT_CANARY_LIVE_SAMPLE_RATE,
      windowSeconds,
      ...comparison,
      evidence: describeLiveComparison(comparison),
    };
  }

  /** Judges a canary or active release on its evaluations alone, by the rule described on {@link inspect}. */
  private evaluationHealth(release: Release, organizationId: string): CanaryHealth {
    const releaseId = release.id;
    const windowSeconds = release.canaryWindowSeconds ?? null;
    const runs = runsWithinWindow(this.evaluations.findRunsByReleaseIdInOrg(releaseId, organizationId), windowSeconds, this.now());
    const { verdict, run } = assessEvaluationHistory(runs, this.minimumScore);
    if (verdict === 'none') {
      return { status: 'unknown', reason: windowSeconds === null ? 'no evaluation result is available' : noEvidenceWithinWindow(windowSeconds) };
    }
    if (verdict === 'pending') return { status: 'unknown', reason: 'evaluation is still running' };
    if (!run) return { status: 'unknown', reason: 'evaluation is healthy' };
    if (verdict === 'fail') return { status: 'failing', release, run };
    return this.compareWithActive(release, run, runs, organizationId);
  }

  /** Judges a canary that cleared the floor, on `runs`, against the active release it would replace. */
  private compareWithActive(release: Release, run: EvalRun, runs: readonly EvalRun[], organizationId: string): CanaryHealth {
    const healthy: CanaryHealth = { status: 'healthy', release, run, reason: 'evaluation is healthy' };
    if (release.status !== 'canary') return healthy;
    const baseline = this.releases.findActivePeerInOrg(release, organizationId);
    if (!baseline) return healthy;
    const comparison = this.compare(runs, baseline.id, organizationId);
    if (!comparison) return healthy;
    const { sequential, paired } = comparison;
    if (sequential.decision !== 'regressed') {
      const reason = sequential.decision === 'healthy'
        ? 'evaluation is healthy and no worse than the active release'
        : 'evaluation is healthy; too few cases yet to tell it from the active release';
      return { ...healthy, reason, comparison };
    }
    const evidence = `sequential test regressed after ${sequential.observations} cases against a ${comparison.baselinePassRate.toFixed(3)} baseline`
      + ` (paired: ${paired.losses} lost, ${paired.wins} won, p=${paired.pValue.toFixed(4)})`;
    return { status: 'regressed', release, run, comparison, evidence };
  }

  /**
   * Tests the case outcomes of the canary's newest finished runs among
   * `canaryRuns` against the active release's on the datasets both were
   * evaluated on, or null when they share none.
   */
  private compare(canaryRuns: readonly EvalRun[], baselineId: string, organizationId: string): CanaryComparison | null {
    const canaryRunsByDataset = newestFinishedRunPerDataset(canaryRuns);
    const baselineRuns = newestFinishedRunPerDataset(this.evaluations.findRunsByReleaseIdInOrg(baselineId, organizationId));
    const outcomes: boolean[] = [];
    const pairs: Array<{ baseline: boolean; candidate: boolean }> = [];
    let baselinePasses = 0;
    let baselineTotal = 0;
    for (const [datasetId, canaryRun] of canaryRunsByDataset) {
      const baselineRun = baselineRuns.get(datasetId);
      if (!baselineRun) continue;
      const candidate = [...this.evaluations.findResultsByRunId(canaryRun.id)].sort((a, b) => a.seq - b.seq);
      const reference = this.evaluations.findResultsByRunId(baselineRun.id);
      const referenceByCase = new Map(reference.filter((result) => result.caseId !== null).map((result) => [result.caseId, result.passed]));
      for (const result of candidate) {
        outcomes.push(result.passed);
        const baselinePassed = result.caseId === null ? undefined : referenceByCase.get(result.caseId);
        if (baselinePassed !== undefined) pairs.push({ baseline: baselinePassed, candidate: result.passed });
      }
      baselinePasses += reference.filter((result) => result.passed).length;
      baselineTotal += reference.length;
    }
    if (outcomes.length === 0 || baselineTotal === 0) return null;
    // Laplace smoothing: a baseline that passed all of a few cases is not known to be perfect.
    const baselinePassRate = (baselinePasses + 1) / (baselineTotal + 2);
    return {
      baselineReleaseId: baselineId,
      baselinePassRate,
      samples: outcomes.length,
      sequential: sequentialRegressionTest(outcomes, baselinePassRate, this.regressionTest),
      paired: pairedRegressionTest(pairs),
    };
  }

  private rollBack(
    release: Release,
    run: EvalRun | null,
    organizationId: string,
    actorId: string,
    why: { transitionReason: string; reason: string; comparison?: CanaryComparison; live?: CanaryLiveComparison },
  ): CanaryAssessment {
    const releaseId = release.id;
    const transition = { actorId: SYSTEM_ACTOR_ID, reason: why.transitionReason };
    const evaluated = run ? { evaluationId: run.id } : {};
    const comparison = { ...(why.comparison ? { comparison: why.comparison } : {}), ...(why.live ? { live: why.live } : {}) };
    let targetReleaseId: string | undefined;
    let reason: string;
    try {
      const target = this.releases.findActivePeerInOrg(release, organizationId);
      if (target) {
        targetReleaseId = target.id;
        if (!this.releases.rollbackAtomicallyInOrg(release.id, target.id, organizationId, transition)) {
          return { action: 'rollback_failed', reason: 'rollback transaction failed', releaseId, targetReleaseId, ...evaluated, ...comparison };
        }
        reason = why.reason;
      } else if (release.status === 'canary') {
        // With nothing to fall back to, leaving the canary live keeps serving the regression.
        if (!this.releases.cutCanaryInOrg(release.id, organizationId, transition)) {
          return { action: 'rollback_failed', reason: 'rollback transaction failed', releaseId, ...evaluated };
        }
        reason = 'evaluation quality regression; canary cut with no active release to restore';
      } else {
        return { action: 'no_action', reason: 'regression detected but the only active release cannot be rolled back', releaseId, ...evaluated };
      }
    } catch (error) {
      return { action: 'rollback_failed', reason: `rollback failed: ${error instanceof Error ? error.message : String(error)}`, releaseId, ...evaluated };
    }

    // The rollback is already committed; an audit failure must not hide it.
    try {
      this.audit.append({
        userId: actorId,
        action: 'release.auto_rollback',
        resource: 'release',
        details: JSON.stringify({ releaseId, targetReleaseId, ...evaluated, ...(run ? { score: run.score } : {}), ...comparison }),
        resourceKind: 'release',
        resourceId: releaseId,
        organizationId,
      });
    } catch (error) {
      reason += ` (audit append failed: ${error instanceof Error ? error.message : String(error)})`;
    }
    return { action: 'rolled_back', reason, releaseId, ...evaluated, ...(targetReleaseId ? { targetReleaseId } : {}), ...comparison };
  }
}

/** The newest finished release-sourced run of each dataset, the runs the promotion gate also judges. */
function newestFinishedRunPerDataset(runs: readonly EvalRun[]): Map<string, EvalRun> {
  const newest = new Map<string, EvalRun>();
  for (const run of runs) {
    if (run.source !== 'release' || !measuredRun(run)) continue;
    const current = newest.get(run.datasetId);
    if (!current || run.startedAt > current.startedAt) newest.set(run.datasetId, run);
  }
  return newest;
}
