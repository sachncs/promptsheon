import type { AppConfig } from '@promptsheon/shared';
import { createModel } from '../agents/model.js';
import { LlmJudge, type JudgeModelFactory } from './judge.js';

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

class DeterministicEvaluator implements Evaluator {
  readonly name = 'deterministic';

  async evaluate(input: EvalInput): Promise<EvalResult> {
    const actual = canonicalText(input.actual);
    const expected = canonicalText(input.expected);
    const passed = actual === expected;
    return {
      score: passed ? 1 : 0,
      passed,
      reasoning: passed ? 'actual output matches expected output' : 'actual output does not match expected output',
    };
  }
}

function canonicalText(value: string): string {
  const trimmed = value.trim();
  try {
    return JSON.stringify(JSON.parse(trimmed));
  } catch {
    return trimmed;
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
 * Builds a judge-backed evaluator. Under the credential-free `simulated`
 * provider it returns a deterministic output-shape scorer instead, so local
 * runs never reach a model.
 */
export function createJudgeEvaluator(
  config: AppConfig,
  name: string,
  instruction: string,
  modelFactory: JudgeModelFactory = () => createModel(config),
): Evaluator {
  if (config.llm.defaultProvider === 'simulated') {
    return { name, evaluate: async (input) => simulatedResult(name, input) };
  }
  return new JudgeEvaluator(name, new LlmJudge(instruction, modelFactory));
}

/** Deterministic, credential-free scorer used when the provider is `simulated`. */
function simulatedResult(name: string, input: EvalInput): EvalResult {
  const actual = input.actual.trim();
  const expected = input.expected.trim();
  if (actual.length === 0) {
    return { score: 0, passed: false, reasoning: `${name}: output is empty` };
  }
  if (expected.length > 0 && canonicalText(actual) === canonicalText(expected)) {
    return { score: 1, passed: true, reasoning: `${name}: output matches the expected value` };
  }
  const score = Math.min(0.9, 0.55 + Math.min(actual.length, 350) / 3500);
  return {
    score,
    passed: score >= 0.5,
    reasoning: `${name}: deterministic simulator score based on non-empty output shape; semantic judging requires a configured provider`,
  };
}

/**
 * Factory for the bundled evaluators. `modelFactory` overrides how judge
 * models are built (used by tests to inject a scripted model).
 */
export function buildEvaluatorRegistry(config: AppConfig, modelFactory?: JudgeModelFactory): Map<string, Evaluator> {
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

/** Sorted names of every evaluator in `registry`. */
export function listEvaluators(registry: Map<string, Evaluator>): string[] {
  return Array.from(registry.keys()).sort();
}
