import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AppConfig, CasStore, Manifest, MutationKind, MutationProposal } from '@promptsheon/shared';
import { Agent, BeforeModelCallEvent, DefaultModelRetryStrategy, ExponentialBackoff, StructuredOutputError, type Model } from '@strands-agents/sdk';
import { invokeAgent, ModelRefusedError, ModelTruncatedError } from '../model-call.js';
import { costCapRefusalOf, type CallScope, type SpendGate } from '../../hardening/cost-caps.js';
import { meteredModelFactory } from '../spend-gated-model.js';
import { ManifestGraphExecutor, validateDag } from '../executor/index.js';
import type { ExecutionTrace } from '../executor/index.js';
import { SseHub } from '../../sse/hub.js';
import { StrandsEvaluatorAdapter } from '../evaluation/evaluator-adapter.js';
import { EvalSuiteRunner } from '../evaluation/suite-runner.js';
import { EVALUATOR_NAMES, EvaluatorRegistry } from '../evaluation/registry.js';
import type { EvaluatorName } from '../evaluation/registry.js';
import type { TraceRepo } from '../../repos/trace.js';
import { MutationProposalExistsError, type MutationProposalRepo } from '../../repos/mutation-proposal.js';
import type { DatasetRepo } from '../../repos/dataset.js';
import { actualFromTrace, type EvaluationAgent } from '../evaluation/evaluation.js';
import type { GoalEvolutionRepo } from '../../repos/goal-evolution.js';
import { computeCostUsd, isPriced, type TokenUsage } from '../../llm/pricing.js';
import { BudgetExceededError, CostMeter } from './cost-meter.js';
import { DEFAULT_HOLDOUT_FRACTION, splitCases } from './holdout.js';
import { RunLock, type SharedRunLeases } from './run-lock.js';

export { EvolutionCapacityError, EvolutionInProgressError } from './run-lock.js';

/** Most cases one evolution reads across its datasets. */
export const MAX_DATASET_CASES = 100;
/**
 * Model calls one revision may spend. The SDK feeds structured-output
 * validation errors back to the model and retries without limit, so an
 * unbounded call would burn tokens on a model that never converges: one
 * attempt plus two repair rounds.
 */
const MAX_REVISER_MODEL_CALLS = 3;

/** Ledger capability the reviser's and the judges' model spend is booked under. */
export const GOAL_EVOLVER_CAPABILITY = 'goal-evolver';
/** Held-out improvement a candidate must show over its baseline to be accepted. */
const DEFAULT_MIN_IMPROVEMENT = 0.05;
/** Tolerance that keeps `0.7 + 0.05` style margins from failing on float error. */
const SCORE_EPSILON = 1e-9;
const MAX_FAILURE_EXAMPLES = 3;
const EXAMPLE_TEXT_CHARS = 500;
const MAX_REVISED_PROMPT_CHARS = 20_000;
const MAX_SNAPSHOTS = 50;
/** Scorers that never call a model and therefore cost nothing to run. */
const NON_LLM_SCORERS: ReadonlySet<string> = new Set(['deterministic']);
/**
 * Token usage assumed for one judge or reviser call whose real usage the
 * evaluation stack does not report. Deliberately generous: a budget guard
 * that under-counts is worse than one that stops slightly early.
 */
const ESTIMATED_CALL_USAGE: TokenUsage = { inputTokens: 4_000, outputTokens: 1_500 };

/** Point-in-time copy of a manifest and its score, kept for observability. */
export interface EvolutionSnapshot {
  iteration: number;
  manifestHash: string;
  manifest: Manifest;
  score: number;
  timestamp: string;
}

/** The kinds of mutation an evolution run can search. */
export type SearchableMutationKind = Extract<MutationKind, 'prompt' | 'model' | 'tool'>;

/** A model a `model` mutation may move a node to. */
export interface ModelTier {
  provider: string;
  modelId: string;
}

/** Limits and mode for one evolution run. */
export interface EvolutionOptions {
  maxIterations: number;
  cooldownMs: number;
  /** Hard cap in USD across executions, judge calls and reviser calls. */
  costBudget: number;
  organizationId?: string;
  /** The person who started the run; its executions' tokens and cost count against them. Absent for a run the platform started. */
  actorId?: string;
  /** Share of dataset cases the reviser never sees (default 0.3). */
  holdoutFraction?: number;
  /** Held-out improvement required to accept a candidate (default 0.05). */
  minImprovement?: number;
  /** Score that ends the run as passing; defaults to the manifest's `evaluation.passThreshold`. */
  passThreshold?: number;
  /** Datasets to score against instead of the manifest's `evaluation.datasets`. */
  datasetIds?: string[];
  /**
   * Kinds of mutation to search (default `['prompt']`). `model` tries moving
   * the weakest node to each of {@link modelTiers}; `tool` tries removing
   * each tool the weakest node declares but never called while it was
   * scored. Both apply to a DAG node, need no reviser call, and are tried
   * before prompt revisions; each is scored on the same held-out check and
   * proposed only if it beats the baseline by `minImprovement`.
   */
  mutationKinds?: readonly SearchableMutationKind[];
  /**
   * Models a `model` mutation may move the weakest node to, such as a
   * cheaper and a stronger tier. Only those of the node's own provider and
   * with a verified price are tried: a mutation never changes provider.
   */
  modelTiers?: readonly ModelTier[];
  /**
   * Stops the run: executions in progress are aborted, no further iteration
   * starts, and the result carries {@link EVOLUTION_CANCELLED_ERROR}. Progress
   * up to that point is saved.
   */
  signal?: AbortSignal;
}

/** The `error` of an evolution result whose run was stopped through its signal. */
export const EVOLUTION_CANCELLED_ERROR = 'cancelled';

/** One assessed manifest within an evolution run. */
interface IterationRecord {
  iteration: number;
  /** The hash of the manifest this record scored. */
  manifestHash: string;
  score: number;
  /** USD spent on this iteration, including execution, judging and revising. */
  cost: number;
  nodeId?: string;
  snapshotId?: string;
  proposalId?: string;
  revised: boolean;
  timestamp: string;
}

/** Raised when the configured scorer cannot produce a score for a run. */
export class ScoringUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`scoring unavailable: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'ScoringUnavailableError';
  }
}

/** Outcome of an evolution run. `manifestHash` is always a manifest that was actually scored. */
export interface EvolutionResult {
  passed: boolean;
  /** Hash of the best scored manifest (same as `bestManifestHash`). */
  manifestHash: string;
  bestScore: number;
  bestManifestHash: string;
  iterations: number;
  totalCost: number;
  history: IterationRecord[];
  error?: string;
  pendingApproval: boolean;
  proposals: MutationProposal[];
}

const RevisionSchema = z.object({
  revisedSubManifest: z.object({
    systemPrompt: z.string().min(1).describe('Revised system prompt for the weakest sub-capability'),
  }).passthrough(),
  changes: z.array(z.string()).describe('Human-readable list of changes made'),
  reasoning: z.string().describe('Why these changes should help achieve the goal'),
});

type Revision = z.infer<typeof RevisionSchema>;

const REVISER_SYSTEM_PROMPT = `You are a Manifest Revision agent. Your job is to improve a single sub-capability's system prompt based on evaluation results.

Given:
- The current sub-manifest (system prompt, model, tools, guardrails)
- The parent goal + acceptance criteria
- Recent eval results (node-level scores)
- Failure cases (inputs + expected outputs + actual outputs)

You produce a JSON object matching the schema:
- revisedSubManifest.systemPrompt: the new prompt
- changes: list of changes you made
- reasoning: why this should achieve the goal

Be conservative: small targeted edits, preserve what works.`;

/** A dataset case with its JSON already parsed. */
interface LoadedCase {
  id: string;
  inputs: Record<string, unknown>;
  expected: unknown;
}

/** A training case the manifest handled poorly, shown to the reviser. */
interface FailingCase {
  inputs: Record<string, unknown>;
  expected: unknown;
  actual: string;
  score: number;
}

/** Dataset cases for a run, split so the reviser can never learn from the held-out set. */
interface DatasetPlan {
  scorer: string;
  train: LoadedCase[];
  holdout: LoadedCase[];
}

/** A manifest together with everything learned from scoring it. */
interface ScoredManifest {
  manifest: Manifest;
  hash: string;
  /** Headline score: mean over every case, or the goal judge's score. */
  score: number;
  /** Mean over held-out cases, or null when none could be held out. */
  holdoutScore: number | null;
  /** Worst training cases, never including held-out ones. */
  failures: FailingCase[];
  weakestNode: string | null;
  /** Which tools each node called across every run this score came from. */
  toolUse: ToolUse;
}

/** A manifest the run will score against its baseline, with what to file if it wins. */
interface Candidate {
  kind: SearchableMutationKind;
  manifest: Manifest;
  hash: string;
  nodeId: string;
  /** What the proposal records as changed. */
  changes: Record<string, unknown>;
  rationale: string;
}

/** A structural candidate before it is applied: the node and the change to make. */
type StructuralChange =
  | { kind: 'model'; nodeId: string; from: ModelTier; to: ModelTier }
  | { kind: 'tool'; nodeId: string; tool: string; runs: number };

/**
 * Tools each node called across the runs of one assessment. A node that ran
 * without a recorded trajectory (replayed from a checkpoint) has unknown
 * tool use, so no tool of it is ever judged unused.
 */
class ToolUse {
  private readonly called = new Map<string, { tools: Set<string>; runs: number }>();
  private readonly unrecorded = new Set<string>();

  record(trace: ExecutionTrace): void {
    for (const [nodeId, result] of Object.entries(trace.nodeResults)) {
      if (result.status === 'pending' || result.status === 'skipped') continue;
      if (!result.toolCalls) {
        this.unrecorded.add(nodeId);
        continue;
      }
      const entry = this.called.get(nodeId) ?? { tools: new Set<string>(), runs: 0 };
      for (const call of result.toolCalls) entry.tools.add(call.tool);
      entry.runs += 1;
      this.called.set(nodeId, entry);
    }
  }

  /** Declared tools the node never called, and over how many runs; null when its tool use is not fully known. */
  neverCalled(nodeId: string, declared: readonly string[]): { tools: string[]; runs: number } | null {
    const entry = this.called.get(nodeId);
    if (!entry || this.unrecorded.has(nodeId)) return null;
    return { tools: declared.filter((tool) => !entry.tools.has(tool)), runs: entry.runs };
  }
}

/** State shared by every step of one evolution run. */
interface RunContext {
  options: EvolutionOptions;
  meter: CostMeter;
  executionIdBase: string;
  /** Resolved lazily on first scoring; `null` once resolved to "no datasets". */
  plan: DatasetPlan | null | undefined;
}

/**
 * GoalBasedEvolutionAgent — iterative loop that scores a Manifest DAG,
 * revises its weakest node and keeps only revisions that measurably help.
 *
 * Each run:
 * 1. Scores the starting manifest (executing it and judging the outputs).
 * 2. If the score meets passThreshold, stops.
 * 3. Otherwise asks the reviser for a new prompt for the weakest node,
 *    scores the candidate, and accepts it only if it beats the baseline on
 *    held-out dataset cases the reviser never saw, by a margin.
 * 4. An accepted candidate becomes a mutation proposal whose evaluation
 *    stays pending: only an independent eval-suite run can make it
 *    approvable. A run never adopts a candidate itself, so it returns the
 *    baseline, and with it the run ends.
 *
 * Hard caps: maxIterations, cooldownMs, a USD cost budget checked before
 * every spend, one run per manifest, and a global concurrency limit.
 * The result always names a manifest that was actually scored.
 */
export class GoalBasedEvolutionAgent {
  private state = new Map<string, GoalEvolutionState>();
  private readonly runLock: RunLock;

  constructor(
    private deps: {
      config: AppConfig;
      hub: SseHub;
      executor: ManifestGraphExecutor;
      cas: CasStore;
      traceRepo?: TraceRepo;
      mutationProposalRepo?: MutationProposalRepo;
      datasetRepo?: DatasetRepo;
      evaluationAgent?: EvaluationAgent;
      goalEvolutionRepo?: GoalEvolutionRepo;
      /** Caps and books the reviser's model spend; share the process-wide gate. */
      spend?: SpendGate;
      /** Model used by the reviser; defaults to the configured provider's model. */
      reviserModel?: Model;
      /** Database leases that keep one run per manifest across server processes. */
      runLeases?: SharedRunLeases;
    },
  ) {
    this.runLock = new RunLock(
      deps.config.selfEvolve.maxConcurrent,
      deps.runLeases ? { leases: deps.runLeases, owner: `evolver-${randomUUID()}` } : undefined,
    );
  }

  /**
   * Evolve `manifest` and return the best scored manifest found.
   *
   * @throws EvolutionInProgressError when this manifest is already evolving.
   * @throws EvolutionCapacityError when the concurrent-run limit is reached.
   */
  async evolve(manifestHash: string, manifest: Manifest, options: EvolutionOptions): Promise<EvolutionResult> {
    const validation = validateDag(manifest);
    if (!validation.valid) {
      return {
        passed: false,
        manifestHash,
        bestScore: 0,
        bestManifestHash: manifestHash,
        iterations: 0,
        totalCost: 0,
        history: [],
        error: `invalid DAG: ${validation.errors.join('; ')}`,
        pendingApproval: false,
        proposals: [],
      };
    }

    const release = this.runLock.acquire(`${options.organizationId ?? 'unscoped'}:${manifestHash}`);
    try {
      return await this.runEvolution(manifestHash, manifest, options);
    } finally {
      release();
    }
  }

  private async runEvolution(manifestHash: string, manifest: Manifest, options: EvolutionOptions): Promise<EvolutionResult> {
    const context: RunContext = {
      options,
      meter: new CostMeter(options.costBudget),
      executionIdBase: `evol-${Date.now()}`,
      plan: undefined,
    };
    const history: IterationRecord[] = [];
    const proposals: MutationProposal[] = [];
    const snapshots: EvolutionSnapshot[] = [];
    /** Model and tool changes still to try, planned from the baseline's scoring. */
    const structural: StructuralChange[] = [];
    // The baseline is the only manifest a run can return: an improving
    // candidate becomes a proposal that an independent eval-suite run must
    // approve, so one noisy judged win can never replace a live agent.
    let baseline: ScoredManifest | null = null;
    let lastError: string | undefined;
    let passed = false;
    // Saved after every iteration, not only when the run ends, so a crash
    // keeps the iterations that finished and the spend they cost.
    const saveProgress = (): void => {
      const resultHash = baseline?.hash ?? manifestHash;
      this.saveState(options.organizationId, manifestHash, {
        currentHash: resultHash,
        bestHash: resultHash,
        bestScore: baseline?.score ?? 0,
        iteration: history.length,
        history: history.map((entry) => ({ iteration: entry.iteration, score: entry.score, manifestHash: entry.manifestHash, at: entry.timestamp })),
        ...(baseline ? { bestManifest: baseline.manifest } : {}),
        totalCost: context.meter.spentUsd,
        snapshots: snapshots.slice(-MAX_SNAPSHOTS),
      });
    };

    for (let i = 0; i < options.maxIterations; i++) {
      if (options.signal?.aborted) {
        lastError = EVOLUTION_CANCELLED_ERROR;
        break;
      }
      const spentBefore = context.meter.spentUsd;
      const executionId = `${context.executionIdBase}-${i + 1}`;
      let candidate: Candidate | null = null;
      let scored: ScoredManifest;

      try {
        if (i === 0) {
          this.broadcast(options.organizationId, 'evolution_iteration', { iteration: 1, manifestHash });
          scored = await this.assess(context, manifest, manifestHash, executionId, 'baseline');
          baseline = scored;
          structural.push(...structuralChanges(scored, options));
        } else {
          if (!baseline) break;
          if (options.cooldownMs > 0) await cooldown(options.cooldownMs, options.signal);
          if (options.signal?.aborted) {
            lastError = EVOLUTION_CANCELLED_ERROR;
            break;
          }
          const change = structural.shift();
          if (change) {
            candidate = await this.structuralCandidate(baseline.manifest, change);
          } else {
            // Structural candidates need no reviser; once they are exhausted only prompt revisions remain.
            if (!searchKinds(options).includes('prompt')) break;
            if (!baseline.weakestNode) {
              lastError = 'no weakest node identified';
              break;
            }
            candidate = await this.promptCandidate(context, baseline, baseline.weakestNode);
          }
          this.broadcast(options.organizationId, 'evolution_iteration', { iteration: i + 1, manifestHash: candidate.hash });
          scored = await this.assess(context, candidate.manifest, candidate.hash, executionId, 'candidate');
        }
      } catch (error) {
        if (options.signal?.aborted) lastError = EVOLUTION_CANCELLED_ERROR;
        else lastError = i > 0 && !(error instanceof BudgetExceededError) ? `revision failed: ${errorMessage(error)}` : errorMessage(error);
        break;
      }

      const record: IterationRecord = {
        iteration: i + 1,
        manifestHash: scored.hash,
        score: scored.score,
        cost: context.meter.spentUsd - spentBefore,
        revised: candidate !== null,
        timestamp: new Date().toISOString(),
        ...(candidate ? { nodeId: candidate.nodeId, snapshotId: candidate.hash } : {}),
      };
      history.push(record);
      snapshots.push({ iteration: i + 1, manifestHash: scored.hash, manifest: scored.manifest, score: scored.score, timestamp: record.timestamp });
      saveProgress();

      const threshold = passThresholdOf(options, manifest);
      if (!candidate) {
        if (scored.score >= threshold) {
          passed = true;
          break;
        }
        continue;
      }

      if (!baseline || !isImprovement(scored, baseline, options.minImprovement ?? DEFAULT_MIN_IMPROVEMENT)) continue;
      try {
        const proposal = this.fileProposal(options, baseline, scored, candidate, executionId);
        proposals.push(proposal);
        record.proposalId = proposal.id;
      } catch (error) {
        if (error instanceof MutationProposalExistsError) {
          // The same change is already awaiting review: the run proposes it, without filing it twice.
          proposals.push(error.existing);
          record.proposalId = error.existing.id;
        } else {
          lastError = `revision failed: ${errorMessage(error)}`;
        }
      }
      break;
    }

    const best = baseline;
    if (passed && best) this.broadcast(options.organizationId, 'evolution_passed', { iteration: history.length, score: best.score });

    const resultHash = best?.hash ?? manifestHash;
    // A run that stopped mid-iteration (an error, the budget) spent money its last save missed.
    saveProgress();
    return {
      passed,
      manifestHash: resultHash,
      bestScore: best?.score ?? 0,
      bestManifestHash: resultHash,
      iterations: history.length,
      totalCost: context.meter.spentUsd,
      history,
      ...(lastError ? { error: lastError } : {}),
      pendingApproval: proposals.length > 0,
      proposals,
    };
  }

  /** Publishes progress to the run's organization; the hub drops events of a run without one. */
  private broadcast(organizationId: string | undefined, kind: string, data: Record<string, unknown>): void {
    this.deps.hub.broadcast({ type: 'status', data: { kind, ...data }, timestamp: new Date().toISOString() }, organizationId);
  }

  /**
   * Files a mutation proposal for an accepted candidate. The proposer's own
   * scores are recorded as unverified context only: `evaluation_status`
   * stays pending until an independent eval-suite run is attached.
   */
  private fileProposal(
    options: EvolutionOptions,
    baseline: ScoredManifest,
    candidateScored: ScoredManifest,
    candidate: Candidate,
    executionId: string,
  ): MutationProposal {
    if (!this.deps.mutationProposalRepo || !options.organizationId) {
      throw new Error('filing a proposal requires mutation proposal storage and organization context');
    }
    return this.deps.mutationProposalRepo.create({
      organizationId: options.organizationId,
      sourceHash: baseline.hash,
      candidateHash: candidate.hash,
      mutationKind: candidate.kind,
      changes: {
        ...candidate.changes,
        evaluation: {
          source: 'self-reported',
          baselineScore: baseline.score,
          candidateScore: candidateScored.score,
          baselineHoldoutScore: baseline.holdoutScore,
          candidateHoldoutScore: candidateScored.holdoutScore,
          candidateExecutionId: executionId,
        },
      },
      rationale: candidate.rationale,
      expectedOutcome: `Improve the goal score from ${baseline.score.toFixed(2)} to ${candidateScored.score.toFixed(2)} toward ${passThresholdOf(options, baseline.manifest).toFixed(2)}.`,
      authorType: 'system',
      authorId: 'goal-evolver',
      risk: 'medium',
      confidence: Math.max(0, Math.min(1, baseline.score)),
    });
  }

  /**
   * Executes `manifest` once, then scores it. Every spend is checked against
   * the budget first, and the run's trace is recorded when a trace repo is set.
   */
  private async assess(
    context: RunContext,
    manifest: Manifest,
    hash: string,
    executionId: string,
    phase: 'baseline' | 'candidate',
  ): Promise<ScoredManifest> {
    const toolUse = new ToolUse();
    const trace = await this.executeTraced(context, manifest, hash, executionId, phase);
    toolUse.record(trace);
    const scoring = await this.scoreAgainstGoal(context, trace, manifest, hash, executionId, toolUse);
    return {
      manifest,
      hash,
      score: scoring.score,
      holdoutScore: scoring.holdoutScore,
      failures: scoring.failures,
      weakestNode: this.findWeakestNode(trace, manifest),
      toolUse,
    };
  }

  private async executeTraced(
    context: RunContext,
    manifest: Manifest,
    hash: string,
    executionId: string,
    phase: 'baseline' | 'candidate',
  ): Promise<ExecutionTrace> {
    context.meter.ensureCanSpend();
    const organizationId = context.options.organizationId ?? 'unscoped';
    const traceRun = this.deps.traceRepo?.startRun({
      organizationId,
      ...(context.options.actorId === undefined ? {} : { actorId: context.options.actorId }),
      name: `evolution:${executionId}`,
      environment: 'dev',
      model: manifest.model?.modelId ?? null,
      attributes: { manifestHash: hash, route: 'goal-evolution', executionId, phase },
    });
    try {
      const trace = await this.deps.executor.execute(hash, manifest, {
        executionId,
        inputs: {},
        environment: 'dev',
        ...(context.options.organizationId ? { organizationId: context.options.organizationId } : {}),
        ...(traceRun ? { traceRunId: traceRun.id } : {}),
        ...(context.options.signal ? { signal: context.options.signal } : {}),
      });
      context.meter.record(trace.totalCost);
      if (traceRun) {
        this.deps.traceRepo?.finalize(traceRun.id, trace.status === 'completed' ? 'success' : 'error', { tokens: trace.totalTokens, costUsd: trace.totalCost });
      }
      return trace;
    } catch (error) {
      if (traceRun) this.deps.traceRepo?.finalize(traceRun.id, 'error');
      throw error;
    }
  }

  private async scoreAgainstGoal(
    context: RunContext,
    trace: ExecutionTrace,
    manifest: Manifest,
    hash: string,
    executionId: string,
    toolUse: ToolUse,
  ): Promise<{ score: number; holdoutScore: number | null; failures: FailingCase[] }> {
    const dataset = await this.scoreAgainstDatasets(context, manifest, hash, executionId, toolUse);
    if (dataset) return dataset;

    const { output: actual, toolCalls } = actualFromTrace(trace);
    if (actual.length === 0) return { score: 0, holdoutScore: null, failures: [] };
    const goal = this.resolveGoal(manifest);

    const declaredScorers = manifest.evaluation.scorers.filter((s): s is EvaluatorName =>
      EVALUATOR_NAMES.includes(s as EvaluatorName),
    );

    try {
      // Multi-scorer path: run every declared scorer and aggregate.
      if (declaredScorers.length > 1) {
        const judgeCalls = declaredScorers.filter((name) => !NON_LLM_SCORERS.has(name)).length;
        this.chargeJudge(context, judgeCalls);
        const runner = new EvalSuiteRunner(this.deps.config, new EvaluatorRegistry(this.deps.config, this.judgeModels(context)));
        const suiteResult = await runner.run(manifest, {
          actual,
          expected: goal,
          inputs: { goal },
          toolCalls,
        });
        // The runner records a scorer that could not run as errored rather than throwing;
        // an aggregate missing a scorer is not a score.
        if (suiteResult.errored) {
          const reasons = suiteResult.scorerResults.filter((result) => result.errored).map((result) => result.reasoning);
          throw new Error(reasons.join('; '));
        }
        return { score: suiteResult.aggregateScore, holdoutScore: null, failures: [] };
      }

      // Single-scorer path: use the resolved primary scorer.
      const scorerName = this.resolveScorerName(manifest);
      this.chargeJudge(context, NON_LLM_SCORERS.has(scorerName) ? 0 : 1);
      const adapter = new StrandsEvaluatorAdapter(this.deps.config, scorerName, this.judgeModels(context));
      const result = await adapter.score({
        actual,
        expected: goal,
        inputs: { goal },
        manifestHash: manifest.id,
        toolCalls,
      });
      return { score: result.score, holdoutScore: null, failures: [] };
    } catch (error) {
      if (error instanceof BudgetExceededError) throw error;
      // Fail closed: a judge outage must never be read as a passing score.
      throw new ScoringUnavailableError(error);
    }
  }

  /**
   * Scores every dataset case by executing the manifest and judging the
   * output. Returns null when the manifest declares no usable datasets.
   * The overall score covers all cases; the held-out mean is reported
   * separately and held-out cases never appear in `failures`.
   */
  private async scoreAgainstDatasets(
    context: RunContext,
    manifest: Manifest,
    hash: string,
    executionId: string,
    toolUse: ToolUse,
  ): Promise<{ score: number; holdoutScore: number | null; failures: FailingCase[] } | null> {
    const plan = this.resolveDatasetPlan(context, manifest);
    if (!plan) return null;
    const unbilled = this.deps.evaluationAgent;
    if (!unbilled) return null;
    const { signal } = context.options;
    // Without a gate `billedTo` refuses exactly what the unbilled agent already refuses; it is still
    // needed to bind the run's signal, so a cancel aborts a judge call in flight.
    const evaluation = this.deps.spend || signal ? unbilled.billedTo(this.deps.spend, this.billingScope(context), undefined, signal) : unbilled;

    const outcomes: Array<{ testCase: LoadedCase; actual: string; score: number; heldOut: boolean }> = [];
    for (const [heldOut, group] of [[false, plan.train], [true, plan.holdout]] as const) {
      for (const testCase of group) {
        signal?.throwIfAborted();
        const caseTrace = await this.executeCase(context, manifest, hash, executionId, testCase);
        toolUse.record(caseTrace);
        const { output: actual, toolCalls } = actualFromTrace(caseTrace);
        this.chargeJudge(context, NON_LLM_SCORERS.has(plan.scorer) ? 0 : 1);
        const result = await evaluation.evaluate({
          actual,
          expected: JSON.stringify(testCase.expected),
          inputs: testCase.inputs,
          context: { manifestHash: hash, datasetCaseId: testCase.id },
          toolCalls,
        }, plan.scorer);
        signal?.throwIfAborted();
        if (!result) throw new Error(`evaluation scorer returned no result: ${plan.scorer}`);
        outcomes.push({ testCase, actual, score: result.score, heldOut });
      }
    }

    const mean = (scores: number[]) => scores.reduce((sum, score) => sum + score, 0) / scores.length;
    const held = outcomes.filter((outcome) => outcome.heldOut);
    const failures = outcomes
      .filter((outcome) => !outcome.heldOut && outcome.score < passThresholdOf(context.options, manifest))
      .sort((a, b) => a.score - b.score)
      .slice(0, MAX_FAILURE_EXAMPLES)
      .map((outcome) => ({ inputs: outcome.testCase.inputs, expected: outcome.testCase.expected, actual: outcome.actual, score: outcome.score }));
    return {
      score: mean(outcomes.map((outcome) => outcome.score)),
      holdoutScore: held.length > 0 ? mean(held.map((outcome) => outcome.score)) : null,
      failures,
    };
  }

  private async executeCase(
    context: RunContext,
    manifest: Manifest,
    hash: string,
    executionId: string,
    testCase: LoadedCase,
  ): Promise<ExecutionTrace> {
    context.meter.ensureCanSpend();
    const trace = await this.deps.executor.execute(hash, manifest, {
      executionId: `${executionId}-case-${testCase.id}`,
      inputs: testCase.inputs,
      environment: 'dev',
      ...(context.options.organizationId ? { organizationId: context.options.organizationId } : {}),
      ...(context.options.signal ? { signal: context.options.signal } : {}),
    });
    context.meter.record(trace.totalCost);
    return trace;
  }

  /** Loads, validates and splits the manifest's datasets once per run. */
  private resolveDatasetPlan(context: RunContext, manifest: Manifest): DatasetPlan | null {
    if (context.plan !== undefined) return context.plan;
    const { organizationId } = context.options;
    const datasetIds = context.options.datasetIds ?? manifest.evaluation.datasets;
    if (!organizationId || !this.deps.datasetRepo || !this.deps.evaluationAgent || datasetIds.length === 0) {
      context.plan = null;
      return null;
    }
    const scorer = manifest.evaluation.primaryScorer ?? manifest.evaluation.scorers[0] ?? 'deterministic';
    if (!this.deps.evaluationAgent.listEvaluators().includes(scorer)) {
      throw new Error(`unknown evaluation scorer: ${scorer}`);
    }
    const cases: LoadedCase[] = [];
    for (const datasetId of datasetIds) {
      const dataset = this.deps.datasetRepo.findByIdInOrg(datasetId, organizationId);
      if (!dataset) throw new Error(`evaluation dataset not found: ${datasetId}`);
      // Sealed cases test a build; evolving against them would turn the test into training data.
      if (dataset.sealed) throw new Error(`evaluation dataset is sealed for testing and cannot guide evolution: ${datasetId}`);
      const datasetCases = this.deps.datasetRepo.findCasesInOrg(datasetId, organizationId);
      if (!datasetCases || datasetCases.length === 0) throw new Error(`evaluation dataset has no cases: ${datasetId}`);
      cases.push(...datasetCases.map(parseCase));
    }
    if (cases.length > MAX_DATASET_CASES) throw new Error(`evaluation dataset exceeds ${MAX_DATASET_CASES} cases`);
    const { train, holdout } = splitCases(cases, context.options.holdoutFraction ?? DEFAULT_HOLDOUT_FRACTION);
    context.plan = { scorer, train, holdout };
    return context.plan;
  }

  /** Reserves and records the estimated cost of `calls` judge calls before they run. */
  private chargeJudge(context: RunContext, calls: number): void {
    if (calls === 0) return;
    const estimate = this.estimateCallCostUsd() * calls;
    context.meter.ensureCanSpend(estimate);
    context.meter.record(estimate);
  }

  /**
   * Estimated cost of one judge or reviser call, priced from the verified
   * price table. An unpriced model fails closed because its spend could
   * not be bounded.
   */
  private estimateCallCostUsd(): number {
    const { defaultModel } = this.deps.config.llm;
    const cost = computeCostUsd(defaultModel, ESTIMATED_CALL_USAGE);
    if (cost === undefined) throw new Error(`cost cannot be enforced: model ${defaultModel} has no verified price`);
    return cost;
  }

  private resolveScorerName(manifest: Manifest): EvaluatorName {
    const meta = manifest.metadata['primaryScorer'];
    if (typeof meta === 'string' && EVALUATOR_NAMES.includes(meta as EvaluatorName)) {
      return meta as EvaluatorName;
    }
    const declared = manifest.evaluation.scorers[0];
    if (typeof declared === 'string' && EVALUATOR_NAMES.includes(declared as EvaluatorName)) {
      return declared as EvaluatorName;
    }
    return 'goal-success-rate';
  }

  private resolveGoal(manifest: Manifest): string {
    const meta = manifest.metadata['goal'];
    if (typeof meta === 'string') return meta;
    return `passThreshold ${manifest.evaluation.passThreshold}`;
  }

  private findWeakestNode(trace: ExecutionTrace, manifest: Manifest): string | null {
    // A single-prompt manifest has no nodes: its own prompt is the only thing to revise.
    if (manifest.nodes.length === 0) return ROOT_TARGET;
    const candidates = Object.entries(trace.nodeResults)
      .filter(([, n]) => n.status === 'failed' || n.error)
      .sort((a, b) => b[1].latencyMs - a[1].latencyMs);
    if (candidates.length === 0) {
      const all = Object.keys(trace.nodeResults);
      return all[0] ?? null;
    }
    return candidates[0]?.[0] ?? null;
  }

  /**
   * Asks the reviser for a new system prompt for one node. Training-set
   * failures are shown as examples; held-out cases are never included.
   */
  private async reviseNode(context: RunContext, base: ScoredManifest, nodeId: string): Promise<Revision> {
    const { manifest } = base;
    const currentPrompt = promptAt(manifest, nodeId);
    if (currentPrompt === undefined) throw new Error(`node ${nodeId} not found`);
    const node = manifest.nodes.find((n) => n.id === nodeId);
    const target = node ? `${node.id} (${node.name}): ${node.goal}` : 'The capability itself (a single prompt with no sub-capabilities)';

    const prompt = `# Parent goal

${this.resolveGoal(manifest)}

# Sub-capability to revise

${target}

Current system prompt:
${currentPrompt}

# Current score: ${base.score.toFixed(2)} (pass threshold ${passThresholdOf(context.options, manifest).toFixed(2)})
${renderFailures(base.failures)}
# Task

Produce a revised sub-manifest with an improved system prompt. Output JSON matching the schema.`;

    const revision = await this.callReviser(context, prompt);

    const revisedPrompt = revision.revisedSubManifest.systemPrompt;
    if (revisedPrompt === currentPrompt) throw new Error('reviser returned the current prompt unchanged');
    if (revisedPrompt.length > MAX_REVISED_PROMPT_CHARS) throw new Error(`revised prompt exceeds ${MAX_REVISED_PROMPT_CHARS} characters`);
    return revision;
  }

  /** Who a run's model calls are billed to: its organization, under the goal-evolver capability. */
  private billingScope(context: RunContext): CallScope {
    return { orgId: context.options.organizationId, capabilityId: GOAL_EVOLVER_CAPABILITY };
  }

  /** Judge models for a goal-scored run, admitted by the spend gate, billed to the run, and stopped with it. */
  private judgeModels(context: RunContext): () => Model {
    const { signal } = context.options;
    return meteredModelFactory({ config: this.deps.config, injected: undefined, spend: this.deps.spend, scope: this.billingScope(context), ...(signal ? { signal } : {}) });
  }

  private async callReviser(context: RunContext, prompt: string): Promise<Revision> {
    const estimate = this.estimateCallCostUsd();
    context.meter.ensureCanSpend(estimate);
    // A fresh agent per call: a shared agent would carry one run's conversation into the next.
    const { reviserModel } = this.deps;
    const { signal } = context.options;
    const model = meteredModelFactory({
      config: this.deps.config,
      injected: reviserModel ? () => reviserModel : undefined,
      spend: this.deps.spend,
      scope: this.billingScope(context),
      ...(signal ? { signal } : {}),
    })();
    const agent = new Agent({
      id: 'goalRevisioner',
      model,
      systemPrompt: REVISER_SYSTEM_PROMPT,
      structuredOutputSchema: RevisionSchema,
      printer: false,
      retryStrategy: new DefaultModelRetryStrategy({
        maxAttempts: 3,
        backoff: new ExponentialBackoff({ baseMs: 1000, maxMs: 10000 }),
      }),
    });
    let modelCalls = 0;
    agent.addHook(BeforeModelCallEvent, (event) => {
      modelCalls += 1;
      if (modelCalls > MAX_REVISER_MODEL_CALLS) event.cancel = true;
    });
    // Cache reads and writes are billed separately from plain input, so all four counts are priced.
    const measuredCost = (usage: TokenUsage | undefined): number | undefined =>
      usage ? computeCostUsd(this.deps.config.llm.defaultModel, usage) : undefined;
    let result;
    try {
      result = await invokeAgent(agent, prompt, { role: 'reviser', ...(signal ? { cancelSignal: signal } : {}) });
    } catch (e) {
      // A refused or cut-off answer was still paid for.
      if (e instanceof ModelRefusedError || e instanceof ModelTruncatedError) {
        context.meter.record(measuredCost(agent.metrics?.accumulatedUsage) ?? estimate);
        throw e;
      }
      // Raised when the budget above cancels the model call after repeated invalid answers.
      if (e instanceof StructuredOutputError) {
        context.meter.record(measuredCost(agent.metrics?.accumulatedUsage) ?? estimate);
        throw new Error(`revision failed: no valid structured output after ${MAX_REVISER_MODEL_CALLS} attempts`, { cause: e });
      }
      throw costCapRefusalOf(e) ?? e;
    }
    context.meter.record(measuredCost(result.metrics?.accumulatedUsage) ?? estimate);
    // Strands ends a cancelled call with a normal-looking result, so the cancel is checked rather than inferred.
    signal?.throwIfAborted();
    const parsed = RevisionSchema.safeParse(result.structuredOutput);
    if (!parsed.success) throw new Error(`reviser returned an invalid revision: ${parsed.error.message}`, { cause: parsed.error });
    return parsed.data;
  }

  /** Asks the reviser for a new prompt for `nodeId` and stores the revised manifest. */
  private async promptCandidate(context: RunContext, baseline: ScoredManifest, nodeId: string): Promise<Candidate> {
    const revision = await this.reviseNode(context, baseline, nodeId);
    const manifest = this.applyRevision(baseline.manifest, nodeId, revision);
    const promptOf = (of: Manifest) => promptAt(of, nodeId) ?? '';
    return {
      kind: 'prompt',
      manifest,
      hash: await this.persistManifest(manifest),
      nodeId,
      changes: { nodeId, before: promptOf(baseline.manifest), after: promptOf(manifest), revision: revision.changes },
      rationale: revision.reasoning,
    };
  }

  /** Applies a model or tool change to the baseline and stores the result. */
  private async structuralCandidate(baseline: Manifest, change: StructuralChange): Promise<Candidate> {
    const { nodeId } = change;
    const describe = change.kind === 'model'
      ? {
        changes: { nodeId, before: change.from, after: change.to },
        rationale: `Move node ${nodeId} from ${change.from.modelId} to ${change.to.modelId}, a model of the same provider (${change.to.provider}).`,
      }
      : {
        changes: { nodeId, removedTool: change.tool },
        rationale: `Node ${nodeId} never called ${change.tool} in ${change.runs} scored runs; without it the node has one less tool to choose wrongly.`,
      };
    const manifest = editNode(baseline, nodeId, (node) => change.kind === 'model'
      ? { ...node, model: { ...node.model, provider: change.to.provider, modelId: change.to.modelId } }
      : { ...node, tools: node.tools.filter((tool) => tool.name !== change.tool) }, { kind: change.kind, ...describe.changes });
    return { kind: change.kind, manifest, hash: await this.persistManifest(manifest), nodeId, ...describe };
  }

  private applyRevision(manifest: Manifest, nodeId: string, revision: Revision): Manifest {
    const systemPrompt = revision.revisedSubManifest.systemPrompt;
    return {
      ...manifest,
      ...(nodeId === ROOT_TARGET ? { prompt: { ...manifest.prompt, systemPrompt } } : {}),
      nodes: manifest.nodes.map((n) =>
        n.id === nodeId
          ? {
              ...n,
              manifest: {
                ...n.manifest,
                prompt: {
                  ...n.manifest.prompt,
                  systemPrompt,
                },
              },
            }
          : n,
      ),
      metadata: {
        ...manifest.metadata,
        lastRevision: {
          nodeId,
          changes: revision.changes,
          reasoning: revision.reasoning,
          at: new Date().toISOString(),
        },
      },
    };
  }

  private async persistManifest(manifest: Manifest): Promise<string> {
    return this.deps.cas.writeObject({
      type: 'blob',
      data: Buffer.from(JSON.stringify(manifest)),
    });
  }

  /** Returns `organizationId`'s persisted or in-memory evolution state for a manifest hash. */
  getState(key: string, organizationId: string): GoalEvolutionState | undefined {
    const cached = this.state.get(stateKey(organizationId, key));
    if (cached) return cached;
    const persisted = this.deps.goalEvolutionRepo?.findByManifestHash(organizationId, key);
    if (!persisted) return undefined;
    this.state.set(stateKey(organizationId, key), persisted.state);
    return persisted.state;
  }

  /** Lightweight summaries of `organizationId`'s evolution runs. */
  listSummaries(organizationId: string): Array<{ manifestHash: string; bestScore: number; iterations: number; lastUpdated: string }> {
    const summaries = new Map(
      (this.deps.goalEvolutionRepo?.listSummaries(organizationId) ?? []).map((summary) => [summary.manifestHash, summary]),
    );
    const prefix = stateKey(organizationId, '');
    for (const [key, state] of this.state.entries()) {
      if (!key.startsWith(prefix)) continue;
      const manifestHash = key.slice(prefix.length);
      summaries.set(manifestHash, {
        manifestHash,
        bestScore: state.bestScore,
        iterations: state.iteration,
        lastUpdated: state.history.at(-1)?.at ?? new Date(0).toISOString(),
      });
    }
    return Array.from(summaries.values());
  }

  /** Keeps the state of a run that belongs to an organization; an unscoped run's state is visible to none. */
  private saveState(organizationId: string | undefined, manifestHash: string, state: GoalEvolutionState): void {
    if (organizationId === undefined) return;
    this.state.set(stateKey(organizationId, manifestHash), state);
    this.deps.goalEvolutionRepo?.upsert(organizationId, manifestHash, state);
  }
}

/** Evolution state is held per organization: identical manifests in two organizations never share it. */
function stateKey(organizationId: string, manifestHash: string): string {
  return `${organizationId}\u0000${manifestHash}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Revision target naming a manifest's own prompt, used when it has no nodes. */
const ROOT_TARGET = '$root';

/** The system prompt a revision target currently has, or undefined for an unknown node. */
function promptAt(manifest: Manifest, nodeId: string): string | undefined {
  if (nodeId === ROOT_TARGET) return manifest.prompt.systemPrompt;
  return manifest.nodes.find((node) => node.id === nodeId)?.manifest.prompt.systemPrompt;
}

/** The kinds of mutation a run searches. */
function searchKinds(options: EvolutionOptions): readonly SearchableMutationKind[] {
  return options.mutationKinds ?? ['prompt'];
}

/**
 * Model and tool changes worth trying on the baseline's weakest node, in a
 * fixed order: model tiers as listed, then unused tools by name. Only a DAG
 * node is changed; a model change stays within the node's provider and
 * goes only to a priced model, so its spend stays bounded.
 */
function structuralChanges(baseline: ScoredManifest, options: EvolutionOptions): StructuralChange[] {
  const kinds = searchKinds(options);
  const nodeId = baseline.weakestNode;
  const node = baseline.manifest.nodes.find((candidate) => candidate.id === nodeId);
  if (!nodeId || !node) return [];
  const changes: StructuralChange[] = [];
  if (kinds.includes('model')) {
    const from: ModelTier = { provider: node.manifest.model.provider, modelId: node.manifest.model.modelId };
    const seen = new Set<string>([from.modelId]);
    for (const tier of options.modelTiers ?? []) {
      if (tier.provider !== from.provider || seen.has(tier.modelId) || !isPriced(tier.modelId)) continue;
      seen.add(tier.modelId);
      changes.push({ kind: 'model', nodeId, from, to: { provider: tier.provider, modelId: tier.modelId } });
    }
  }
  if (kinds.includes('tool')) {
    const unused = baseline.toolUse.neverCalled(nodeId, node.manifest.tools.map((tool) => tool.name));
    for (const tool of [...new Set(unused?.tools ?? [])].sort()) changes.push({ kind: 'tool', nodeId, tool, runs: unused?.runs ?? 0 });
  }
  return changes;
}

/** A copy of `manifest` with one node's own manifest edited, stamped with what changed. */
function editNode(manifest: Manifest, nodeId: string, edit: (node: Manifest) => Manifest, change: Record<string, unknown>): Manifest {
  return {
    ...manifest,
    nodes: manifest.nodes.map((node) => (node.id === nodeId ? { ...node, manifest: edit(node.manifest) } : node)),
    metadata: { ...manifest.metadata, lastRevision: { nodeId, changes: change, at: new Date().toISOString() } },
  };
}

/** The score that counts as passing for this run. */
function passThresholdOf(options: EvolutionOptions, manifest: Manifest): number {
  return options.passThreshold ?? manifest.evaluation.passThreshold;
}

/** True when `candidate` beats `baseline` by `margin`, judged on held-out cases when both have them. */
function isImprovement(candidate: ScoredManifest, baseline: ScoredManifest, margin: number): boolean {
  if (candidate.holdoutScore !== null && baseline.holdoutScore !== null) {
    return candidate.holdoutScore >= baseline.holdoutScore + margin - SCORE_EPSILON;
  }
  return candidate.score >= baseline.score + margin - SCORE_EPSILON;
}

function parseCase(testCase: { id: string; inputs: string; expected: string }): LoadedCase {
  try {
    const inputs: unknown = JSON.parse(testCase.inputs);
    const expected: unknown = JSON.parse(testCase.expected);
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) throw new Error('inputs must be an object');
    return { id: testCase.id, inputs: z.record(z.string(), z.unknown()).parse(inputs), expected };
  } catch (error) {
    throw new Error(`evaluation case ${testCase.id} contains invalid JSON: ${errorMessage(error)}`);
  }
}

function clip(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > EXAMPLE_TEXT_CHARS ? `${text.slice(0, EXAMPLE_TEXT_CHARS)}...` : text;
}

function renderFailures(failures: FailingCase[]): string {
  if (failures.length === 0) return '';
  const lines = failures.map((failure, index) =>
    `${index + 1}. score ${failure.score.toFixed(2)}\n   input: ${clip(failure.inputs)}\n   expected: ${clip(failure.expected)}\n   actual: ${clip(failure.actual)}`);
  return `\n# Failing examples\n\n${lines.join('\n')}\n`;
}

/** Durable per-manifest evolution state served by the goal observability routes. */
interface GoalEvolutionState {
  currentHash: string;
  bestHash: string;
  bestScore: number;
  iteration: number;
  /** Persisted iteration history so /api/goals/:hash drilldown
   *  has real data after a cycle. Updated atomically with state. */
  history: Array<{ iteration: number; score: number; manifestHash: string; at: string }>;
  /** Best-so-far snapshot (manifest + score). Persists alongside state. */
  bestManifest?: Manifest;
  /** Total $ spent by this goal's runs. */
  totalCost: number;
  /** Per-iteration snapshots (cap to last 50 to bound memory). */
  snapshots: EvolutionSnapshot[];
}

/** Waits `ms` between iterations, or less when `signal` aborts. */
function cooldown(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
  });
}
