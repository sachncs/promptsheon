import type { AppConfig, EvalRun, DatasetCase, Manifest } from '@promptsheon/shared';
import { z } from 'zod';
import {
  type EvalInput,
  type EvalResult,
  type ToolCallRecord,
} from '../../evaluation/evaluators.js';
import type { JudgeModelFactory } from '../../evaluation/judge.js';
import { EvaluatorRegistry } from './registry.js';
import { intentOfManifest } from '../../evaluation/intent-fidelity.js';
import type { CallScope, SpendGate } from '../../hardening/cost-caps.js';
import { meteredModelFactory } from '../spend-gated-model.js';
import { EvalSuiteRunner } from './suite-runner.js';

const EvaluationInputsSchema = z.record(z.string(), z.unknown());

/**
 * The inputs of a stored dataset case: its JSON must be an object.
 *
 * @throws Error when the case's inputs are not a JSON object.
 */
export function parseEvaluationInputs(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error('evaluation case inputs are not valid JSON', { cause: error });
  }
  const result = EvaluationInputsSchema.safeParse(parsed);
  if (!result.success) throw new Error('evaluation case inputs must be a JSON object');
  return result.data;
}

function parseEvaluationExpected(raw: string): unknown {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed;
  } catch (error) {
    throw new Error('evaluation case expected value is not valid JSON', { cause: error });
  }
}

/** Per-case verdict. `error` means the case could not be scored at all. */
type CaseOutcome = 'pass' | 'fail' | 'error';

/** What one case run reports to `onCaseResult`. */
export interface CaseResult {
  caseId: string;
  seq: number;
  passed: boolean;
  outcome: CaseOutcome;
  actual: string;
  /** Scorer reasoning for pass/fail, or the failure message for `error`. */
  error: string;
  latencyMs: number;
}

/** The counts, score and verdict of an eval run that scored `total` cases. */
export type EvalRunTally = Pick<EvalRun, 'score' | 'passed' | 'failed' | 'total' | 'status'>;

/**
 * Tallies an eval run that scored `total` cases, `passed` of them passing:
 * it passes only when it scored a case and none failed or errored.
 */
export function tallyEvalRun(passed: number, total: number): EvalRunTally {
  const failed = total - passed;
  return {
    score: total === 0 ? 0 : passed / total,
    passed,
    failed,
    total,
    status: failed === 0 && total > 0 ? 'passed' : 'failed',
  };
}

/** Output of the system under evaluation, optionally with its trajectory. */
export type ActualOutput = string | { output: string; toolCalls?: ToolCallRecord[]; transcript?: string };

/** The parts of an execution trace a judge scores: each node's output and tool calls. */
export interface ScorableTrace {
  nodeResults: Record<string, { output: string; toolCalls?: ToolCallRecord[] }>;
}

/**
 * The answer and trajectory of a run, for scoring: the non-empty node
 * outputs joined in node order, and every tool call in the same order, so
 * trajectory judges see what the agent did and not only what it said.
 */
export function actualFromTrace(trace: ScorableTrace): { output: string; toolCalls: ToolCallRecord[] } {
  const nodes = Object.values(trace.nodeResults);
  return {
    output: nodes.map((node) => node.output).filter((output) => output.length > 0).join('\n\n'),
    toolCalls: nodes.flatMap((node) => node.toolCalls ?? []),
  };
}

type CaseScorer = (input: EvalInput) => Promise<{ passed: boolean; reasoning: string; errored?: boolean }>;

function normaliseActual(actual: ActualOutput): { output: string; toolCalls?: ToolCallRecord[]; transcript?: string } {
  return typeof actual === 'string' ? { output: actual } : actual;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Scores dataset cases against a system under test.
 *
 * Judges run on the injected model factory. Without one they refuse billable
 * calls; {@link EvaluationAgent.billedTo} gives a copy whose judges are admitted
 * by a spend gate and billed to an organization.
 */
export class EvaluationAgent {
  private readonly evaluators: EvaluatorRegistry;
  private readonly suiteRunner: EvalSuiteRunner;

  constructor(private readonly config: AppConfig, private readonly modelFactory?: JudgeModelFactory) {
    this.evaluators = new EvaluatorRegistry(config, modelFactory);
    this.suiteRunner = new EvalSuiteRunner(config, this.evaluators);
  }

  /**
   * A copy of this agent whose judge model calls are admitted by `spend` and
   * billed to `scope`, each call's cost told to `onSpent` once booked. Without
   * a gate, judges of the configured provider refuse billable calls (see
   * `meteredModelFactory`). When `signal` aborts, every judge call of the
   * copy stops, one in flight included: the run it scores was cancelled.
   */
  billedTo(spend: SpendGate | undefined, scope: CallScope, onSpent?: (costUsd: number) => void, signal?: AbortSignal): EvaluationAgent {
    return new EvaluationAgent(this.config, meteredModelFactory({
      config: this.config, injected: this.modelFactory, spend, scope, ...(onSpent ? { onSpent } : {}), ...(signal ? { signal } : {}),
    }));
  }

  /** Return the evaluator names exposed by this agent. */
  listEvaluators(): string[] {
    return [...this.evaluators.list()].sort();
  }

  /** Score one output with a named evaluator, or return null when unknown. */
  async evaluate(input: EvalInput, evaluatorName: string): Promise<EvalResult | null> {
    if (!this.evaluators.has(evaluatorName)) return null;
    return this.evaluators.get(evaluatorName).evaluate(input);
  }

  /**
   * Run the eval suite: for each case, get the actual output from
   * getActual(), score it, and aggregate.
   *
   * The evalRun.scorer field selects the evaluator (default 'llm-judge').
   * When `manifest` lists multiple scorers in `manifest.evaluation.scorers`,
   * the multi-scorer suite-runner is used instead.
   *
   * Each case is isolated: a malformed case, a failing `getActual`, or a
   * scorer error yields an `error` outcome (counted as failed) and the run
   * continues, so one flaky provider call cannot discard the whole run.
   *
   * When `signal` aborts the run stops between cases and rejects with its
   * reason; a case it cut short is not reported.
   */
  async runEval(
    evalRun: EvalRun,
    cases: DatasetCase[],
    getActual: (inputs: Record<string, unknown>) => Promise<ActualOutput>,
    onProgress?: (completed: number, total: number) => void,
    manifest?: Manifest,
    onCaseResult?: (result: CaseResult) => void,
    signal?: AbortSignal,
  ): Promise<EvalRun> {
    let score: CaseScorer;
    if (manifest && manifest.evaluation.scorers.length > 1) {
      score = async (input) => {
        const suite = await this.suiteRunner.run(manifest, input);
        return {
          passed: suite.passed,
          reasoning: suite.scorerResults.map((item) => item.reasoning).join('; '),
          errored: suite.errored,
        };
      };
    } else {
      const evaluator = this.evaluators.get(evalRun.scorer || 'llm-judge');
      score = async (input) => {
        const result = await evaluator.evaluate(input);
        return { passed: result.passed, reasoning: result.reasoning };
      };
    }

    // An agent built from an intent is judged against it: every scorer sees the goal, criteria and non-goals.
    const intent = intentOfManifest(manifest);
    const context = intent ? { intent } : undefined;
    let passed = 0;
    for (let i = 0; i < cases.length; i++) {
      signal?.throwIfAborted();
      const result = await this.runCase(cases[i]!, getActual, score, context);
      signal?.throwIfAborted();
      if (result.outcome === 'pass') passed++;
      onCaseResult?.(result);
      onProgress?.(i + 1, cases.length);
    }

    return { ...evalRun, ...tallyEvalRun(passed, cases.length), finishedAt: new Date().toISOString() };
  }

  private async runCase(
    testCase: DatasetCase,
    getActual: (inputs: Record<string, unknown>) => Promise<ActualOutput>,
    score: CaseScorer,
    context: Record<string, unknown> | undefined,
  ): Promise<CaseResult> {
    const startedAt = Date.now();
    let actual = '';
    try {
      const inputs = parseEvaluationInputs(testCase.inputs);
      const expected = parseEvaluationExpected(testCase.expected);
      const produced = normaliseActual(await getActual(inputs));
      actual = produced.output;
      const verdict = await score({
        actual,
        expected: JSON.stringify(expected),
        inputs,
        ...(context ? { context } : {}),
        ...(produced.toolCalls ? { toolCalls: produced.toolCalls } : {}),
        ...(produced.transcript ? { transcript: produced.transcript } : {}),
      });
      return {
        caseId: testCase.id,
        seq: testCase.seq,
        passed: verdict.passed && !verdict.errored,
        outcome: verdict.errored ? 'error' : verdict.passed ? 'pass' : 'fail',
        actual,
        error: verdict.reasoning,
        latencyMs: Date.now() - startedAt,
      };
    } catch (error) {
      return {
        caseId: testCase.id,
        seq: testCase.seq,
        passed: false,
        outcome: 'error',
        actual,
        error: `evaluation error: ${describeError(error)}`,
        latencyMs: Date.now() - startedAt,
      };
    }
  }
}
