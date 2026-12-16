import type { AppConfig } from '@promptsheon/shared';
import { comparableText } from './expected.js';
import { LlmJudge, strandsJudgeTransport, type JudgeModelFactory } from './judge.js';

/** One tool invocation made by the agent under evaluation. */
export interface ToolCallRecord {
  tool: string;
  args: Record<string, unknown>;
  result?: unknown;
}

/**
 * Input shared by every evaluator. `toolCalls` and `transcript` carry the
 * agent's trajectory so trajectory-oriented judges can score the steps taken
 * rather than only the final answer.
 */
export interface EvalInput {
  actual: string;
  expected: string;
  inputs: Record<string, unknown>;
  context?: Record<string, unknown>;
  toolCalls?: ToolCallRecord[];
  transcript?: string;
}

/** Outcome of scoring one input. */
export interface EvalResult {
  score: number;
  passed: boolean;
  reasoning: string;
}

/** Scores one {@link EvalInput}. */
export interface Evaluator {
  readonly name: string;
  evaluate(input: EvalInput): Promise<EvalResult>;
}

/**
 * Exact match without a model: the answer passes when it equals the expected
 * value as {@link comparableText} reads both, so a plain-text answer matches
 * the JSON string it is expected to be and structured answers compare as JSON.
 */
class DeterministicEvaluator implements Evaluator {
  readonly name = 'deterministic';

  async evaluate(input: EvalInput): Promise<EvalResult> {
    const actual = comparableText(input.actual);
    const expected = comparableText(input.expected);
    const passed = actual === expected;
    return {
      score: passed ? 1 : 0,
      passed,
      reasoning: passed ? 'actual output matches expected output' : 'actual output does not match expected output',
    };
  }
}

/** Evaluator that delegates to the shared {@link LlmJudge}. */
class JudgeEvaluator implements Evaluator {
  constructor(public readonly name: string, private readonly judge: LlmJudge) {}

  evaluate(input: EvalInput): Promise<EvalResult> {
    return this.judge.judge(input);
  }
}

/**
 * Builds an evaluator that scores with an {@link LlmJudge} on `modelFactory`'s
 * models. There is no default: the factory decides who pays for judging, so a
 * caller must pass a metered one (or `unbilledModelFactory`, which refuses).
 */
export function createJudgeEvaluator(
  config: AppConfig,
  name: string,
  instruction: string,
  modelFactory: JudgeModelFactory,
): Evaluator {
  return new JudgeEvaluator(name, new LlmJudge(instruction, strandsJudgeTransport(modelFactory), config.llm.judgeVotes ?? 1));
}

/**
 * Factory for the bundled evaluators. `modelFactory` builds the judges'
 * models and decides who pays for them (tests point it at recorded Claude
 * exchanges).
 */
export function buildEvaluatorRegistry(config: AppConfig, modelFactory: JudgeModelFactory): Map<string, Evaluator> {
  const reg = new Map<string, Evaluator>();
  reg.set('deterministic', new DeterministicEvaluator());
  const judges: Array<[string, string]> = [
    ['llm-judge', 'You are an evaluation judge. Score the actual output against expected on 0-1.'],
    ['helpfulness', 'You are evaluating helpfulness. Score 0-1 how helpful the actual response is.'],
    ['coherence', 'You are evaluating coherence and structure. Score 0-1.'],
    ['correctness', 'You are evaluating factual correctness. Score 0-1.'],
    ['goal-success-rate', 'You are evaluating whether the actual output achieves the stated goal. Score 0-1.'],
  ];
  for (const [name, instruction] of judges) {
    reg.set(name, createJudgeEvaluator(config, name, instruction, modelFactory));
  }
  return reg;
}

/** Looks up an evaluator by name, throwing when it is not registered. */
export function getEvaluator(registry: Map<string, Evaluator>, name: string): Evaluator {
  const e = registry.get(name);
  if (!e) throw new Error(`unknown evaluator: ${name}`);
  return e;
}
