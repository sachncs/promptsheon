import type { AppConfig, Manifest } from '@promptsheon/shared';
import type { ToolCallRecord } from '../../evaluation/evaluators.js';
import { EvaluatorRegistry } from './registry.js';

/**
 * Input handed to one suite scorer: the output and expectation, the case inputs and context, and
 * the tool calls and transcript the run produced.
 */
export interface SuiteScorerInput {
  /** Output from the manifest execution. Concatenated node outputs. */
  actual: string;
  /** Per-scorer expected value (goal text, expected answer, etc). */
  expected?: string;
  /** Per-scorer inputs map. */
  inputs?: Record<string, unknown>;
  /** Per-scorer invocation context. */
  context?: Record<string, unknown>;
  /** Tool calls made by the agent, for trajectory-oriented scorers. */
  toolCalls?: ToolCallRecord[];
  /** Conversation transcript, for trajectory-oriented scorers. */
  transcript?: string;
}

/** Result of one scorer. `errored` means it could not run (never a pass). */
export interface SuiteScorerResult {
  evaluatorName: string;
  score: number;
  passed: boolean;
  reasoning: string;
  errored?: boolean;
}

/** Aggregate of every scorer; `errored` is true when any scorer could not run. */
export interface SuiteRunResult {
  scorerResults: SuiteScorerResult[];
  aggregateScore: number;
  passed: boolean;
  errored: boolean;
}

/** Scorers, case input and manifest hash for one run of an evaluation suite. */
export interface SuiteRunOptions {
  /** Scorer names to run. Falls back to manifest.evaluation.scorers. */
  scorers?: string[];
  /** Override expected/inputs/context for all scorers uniformly. */
  input?: SuiteScorerInput;
  /** Override inputs schema output for `manifest.id`. */
  manifestHash?: string;
}

/**
 * EvalSuiteRunner — runs a list of scorers against a single execution
 * output and aggregates results.
 *
 * Aggregation rules (v1, equal weights):
 * - `aggregateScore = average of all scorer scores`
 * - `passed = all scorers must pass (AND semantics)`
 *
 * The runner is stateless; instances are cheap to create. The
 * {@link EvaluatorRegistry} handles per-evaluator caching.
 */
export class EvalSuiteRunner {
  constructor(config: AppConfig, private readonly registry: EvaluatorRegistry = new EvaluatorRegistry(config)) {}

  /**
   * Run all scorers in `manifest.evaluation.scorers` (or `options.scorers`)
   * against `actual` output.
   *
   * A scorer that is unknown or throws is recorded as an errored, failed
   * result instead of aborting the others or being silently dropped.
   */
  async run(manifest: Manifest, input: SuiteScorerInput, options: SuiteRunOptions = {}): Promise<SuiteRunResult> {
    const scorerNames = options.scorers ?? manifest.evaluation.scorers;
    if (scorerNames.length === 0) {
      return { scorerResults: [], aggregateScore: 0, passed: false, errored: false };
    }

    const scorerResults: SuiteScorerResult[] = [];
    for (const name of scorerNames) {
      scorerResults.push(await this.runScorer(name, manifest, input, options));
    }
    return this.aggregate(scorerResults);
  }

  private async runScorer(
    name: string,
    manifest: Manifest,
    input: SuiteScorerInput,
    options: SuiteRunOptions,
  ): Promise<SuiteScorerResult> {
    try {
      const evaluator = this.registry.get(name);
      const result = await evaluator.evaluate({
        actual: input.actual,
        expected: input.expected ?? '',
        inputs: input.inputs ?? {},
        context: { ...input.context, manifestHash: options.manifestHash ?? manifest.id },
        ...(input.toolCalls ? { toolCalls: input.toolCalls } : {}),
        ...(input.transcript ? { transcript: input.transcript } : {}),
      });
      return {
        evaluatorName: evaluator.name,
        score: result.score,
        passed: result.passed,
        reasoning: result.reasoning,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { evaluatorName: name, score: 0, passed: false, reasoning: `${name}: evaluator error: ${message}`, errored: true };
    }
  }

  /**
   * Aggregate a list of pre-computed scorer results using equal-weight
   * averaging and AND-semantics for pass/fail.
   */
  aggregate(scorerResults: SuiteScorerResult[]): SuiteRunResult {
    if (scorerResults.length === 0) {
      return { scorerResults, aggregateScore: 0, passed: false, errored: false };
    }
    const aggregateScore = scorerResults.reduce((s, r) => s + r.score, 0) / scorerResults.length;
    const errored = scorerResults.some((r) => r.errored);
    const passed = !errored && scorerResults.every((r) => r.passed);
    return { scorerResults, aggregateScore, passed, errored };
  }
}
