import type { AppConfig } from '@promptsheon/shared';
import { createJudgeEvaluator, type Evaluator } from '../../evaluation/evaluators.js';
import type { JudgeModelFactory } from '../../evaluation/judge.js';
import { unbilledModelFactory } from '../spend-gated-model.js';

/** Input accepted by {@link LLMScorer}. */
export interface ScorerInput {
  actual: string;
  expected: string;
  inputs: Record<string, unknown>;
}

/** Validated scorer outcome. */
export interface ScorerResult {
  score: number;
  passed: boolean;
  reasoning: string;
}

const SCORER_INSTRUCTION = `You are an evaluation scorer. Compare actual outputs against expected outputs and score them.

Score 1.0 = perfect match
Score 0.0 = completely wrong
Score 0.5 = partially correct`;

/**
 * Compares an actual output with an expected one through the shared judge.
 * Without `modelFactory` the judge refuses billable calls (see `unbilledModelFactory`).
 */
export class LLMScorer {
  private readonly evaluator: Evaluator;

  constructor(config: AppConfig, modelFactory?: JudgeModelFactory) {
    this.evaluator = createJudgeEvaluator(config, 'scorer', SCORER_INSTRUCTION, modelFactory ?? unbilledModelFactory(config));
  }

  /** Scores one input; rejects with a typed parse error on unusable judge output. */
  score(input: ScorerInput): Promise<ScorerResult> {
    return this.evaluator.evaluate(input);
  }
}
