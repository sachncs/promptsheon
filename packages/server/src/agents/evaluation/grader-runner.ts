import type {
  GraderKind,
  LlmRubricConfig,
  RegexMatchConfig,
  SchemaStateCheckConfig,
  ToolCallAssertionConfig,
  TrajectoryMatchConfig,
  TranscriptDiffConfig,
  GraderSpec,
} from '@promptsheon/shared';
import { scoreTrajectory, validateRegexPattern } from '@promptsheon/shared';
import { z } from 'zod';
import type { ToolCallRecord } from '../../evaluation/evaluators.js';
import type { RubricGrader } from '../../evaluation/rubric-judge.js';
import { BoundedRegexMatcher, REGEX_MATCH_TIMEOUT_MS, undecidedMatchReason } from '../../security/bounded-regex.js';

/** Trial data a grader set is applied to. */
export interface GraderRunInput {
  output: string;
  transcript?: string;
  finalState?: Record<string, unknown>;
  toolCalls?: ToolCallRecord[];
  referenceTranscript?: string;
}

/** Outcome of one grader. `evaluated: false` means it could not be scored and never counts as a pass. */
interface GraderResult {
  name: string;
  weight: number;
  passed: boolean;
  score: number;
  reason: string;
  evaluated: boolean;
}

/** Outcome of a whole grader set against one trial. */
export type GraderRunResult = {
  results: GraderResult[];
  /** Weighted mean of grader scores; 0 when a hard grader vetoed the trial. */
  weightedScore: number;
  passed: boolean;
  /** Names of hard graders that failed and vetoed the trial. */
  vetoedBy: string[];
};

/** Score at or above which a weighted trial score counts as a pass. */
const PASS_SCORE = 0.5;

/**
 * Total regex matching time one runner (one eval run or gate check) may
 * spend. A run grades many trials with many graders; without a total, each
 * pathological match costing its own timeout would still add up to minutes of
 * a blocked event loop.
 */
const REGEX_RUN_BUDGET_MS = 2_000;

/**
 * Graders that encode a requirement rather than a quality preference: a
 * missing tool call or a wrong final state cannot be offset by other graders
 * scoring well, so a failure vetoes the trial.
 */
/** How a trajectory breaks each order mode, for the grader's reason. */
const ORDER_PROBLEM: Record<TrajectoryMatchConfig['order'], string> = {
  exact: 'calls differ from the exact expected path',
  in_order: 'expected calls out of order',
  any_order: 'expected calls missing',
};

// A broken order, a forbidden tool or an overrun budget is a wrong trajectory however the rest scores.
const HARD_GRADER_KINDS: ReadonlySet<GraderKind> = new Set(['schema_state_check', 'tool_call_assertion', 'trajectory_match']);

type GraderOutcome = { passed: boolean; score: number; reason: string; evaluated?: boolean };

/**
 * Applies a set of grader specs to a run. Every grader but `llm_rubric` is
 * decided without a model call. An `llm_rubric` grader is decided by the
 * rubric grader when one is given; without one it is reported as not
 * evaluated, which fails the trial rather than letting an unscored rubric
 * inflate the result.
 */
export class GraderRunner {
  // One per runner, so the regex budget covers every trial the runner grades.
  private readonly regexMatcher = new BoundedRegexMatcher({ perMatchMs: REGEX_MATCH_TIMEOUT_MS, totalMs: REGEX_RUN_BUDGET_MS });

  constructor(private readonly specs: GraderSpec[], private readonly rubrics?: RubricGrader) {}

  /** Grades one trial. */
  async run(input: GraderRunInput): Promise<GraderRunResult> {
    const outcomes = await Promise.all(this.specs.map((spec) => this.runOne(spec, input)));
    const results: GraderResult[] = this.specs.map((spec, index) => {
      const match = outcomes[index]!;
      return {
        name: spec.name,
        weight: spec.weight,
        passed: match.passed,
        score: match.score,
        reason: match.reason,
        evaluated: match.evaluated ?? true,
      };
    });

    const totalWeight = results.reduce((s, r) => s + r.weight, 0) || 1;
    const meanScore = results.reduce((s, r) => s + r.score * r.weight, 0) / totalWeight;
    const vetoedBy = this.specs
      .filter((spec, i) => HARD_GRADER_KINDS.has(spec.kind) && !results[i]!.passed)
      .map((spec) => spec.name);
    const vetoed = vetoedBy.length > 0;
    const allEvaluated = results.every((r) => r.evaluated);
    return {
      results,
      weightedScore: vetoed ? 0 : meanScore,
      passed: !vetoed && allEvaluated && meanScore >= PASS_SCORE,
      vetoedBy,
    };
  }

  private async runOne(
    spec: GraderSpec,
    input: GraderRunInput,
  ): Promise<GraderOutcome> {
    const cfg = spec.config;
    switch (cfg.kind) {
      case 'regex_match':
        return this.regexMatch(spec.name, cfg, input);
      case 'schema_state_check':
        return this.schemaStateCheck(spec.name, cfg, input);
      case 'tool_call_assertion':
        return this.toolCallAssertion(spec.name, cfg, input);
      case 'trajectory_match':
        return this.trajectoryMatch(spec.name, cfg, input);
      case 'transcript_diff':
        return this.transcriptDiff(spec.name, cfg, input);
      case 'llm_rubric':
        return this.llmRubric(spec.name, cfg, input);
    }
  }

  private regexMatch(name: string, cfg: RegexMatchConfig, input: GraderRunInput): GraderOutcome {
    const haystack = (cfg.field === 'output' ? input.output : cfg.field === 'transcript' ? input.transcript : undefined) ?? '';
    let re: RegExp;
    try {
      re = new RegExp(cfg.pattern, cfg.flags ?? '');
    } catch (err) {
      return { passed: false, score: 0, reason: `${name}: invalid regex (${err instanceof Error ? err.message : String(err)})` };
    }
    // Suites stored before patterns were screened at write time may still hold unsafe ones.
    const rejection = validateRegexPattern(cfg.pattern);
    if (rejection) return { passed: false, score: 0, reason: `${name}: unsafe regex (${rejection})` };
    const outcome = this.regexMatcher.test(re, haystack);
    const undecided = undecidedMatchReason(outcome);
    // An interrupted match proves nothing either way, so it is unscored and can never pass the trial.
    if (undecided) return { passed: false, score: 0, evaluated: false, reason: `${name}: ${undecided}` };
    const passed = outcome.kind === 'match';
    return {
      passed,
      score: passed ? 1 : 0,
      reason: passed ? `${name}: matched` : `${name}: pattern not found`,
    };
  }

  private schemaStateCheck(name: string, cfg: SchemaStateCheckConfig, input: GraderRunInput): GraderOutcome {
    const target = input.finalState ?? {};
    // Lightweight structural check, not a JSON-Schema engine: every key in
    // `required` must exist and every key in `properties` must have the
    // declared primitive type.
    const parsed = StateSchema.safeParse(cfg.schema);
    if (!parsed.success) return { passed: false, score: 0, reason: `${name}: unsupported schema (${parsed.error.issues[0]?.message ?? 'invalid'})` };
    const { required = [], properties = {} } = parsed.data;
    const missing = required.filter((k) => !(k in target));
    if (missing.length > 0) {
      return { passed: false, score: 0, reason: `${name}: missing keys (${missing.join(', ')})` };
    }
    const mismatches = Object.entries(properties)
      .filter(([k, declaredType]) => k in target && !hasType(target[k], declaredType))
      .map(([k]) => k);
    if (mismatches.length > 0) {
      return { passed: false, score: 0, reason: `${name}: type mismatch (${mismatches.join(', ')})` };
    }
    return { passed: true, score: 1, reason: `${name}: schema satisfied` };
  }

  private toolCallAssertion(name: string, cfg: ToolCallAssertionConfig, input: GraderRunInput) {
    const calls = input.toolCalls ?? [];
    let matched = 0;
    for (const expected of cfg.calls) {
      const found = calls.find((c) => {
        if (c.tool !== expected.tool) return false;
        for (const [k, v] of Object.entries(expected.argsMatcher)) {
          if (JSON.stringify(c.args[k]) !== JSON.stringify(v)) return false;
        }
        return true;
      });
      if (found) matched++;
    }
    // An assertion that names no call asserts nothing, so it cannot vouch for a trial.
    if (cfg.calls.length === 0) return { passed: false, score: 0, evaluated: false, reason: `${name}: asserts no tool calls` };
    const score = matched / cfg.calls.length;
    return {
      passed: matched === cfg.calls.length,
      score,
      reason: `${name}: matched ${matched}/${cfg.calls.length} expected calls`,
    };
  }

  private trajectoryMatch(name: string, cfg: TrajectoryMatchConfig, input: GraderRunInput): GraderOutcome {
    const tools = (input.toolCalls ?? []).map((call) => call.tool);
    const result = scoreTrajectory(tools, {
      expected: cfg.expected,
      order: cfg.order,
      ...(cfg.forbidden ? { forbidden: cfg.forbidden } : {}),
      ...(cfg.maxSteps !== undefined ? { maxSteps: cfg.maxSteps } : {}),
    });
    const problems = [
      result.orderHeld ? null : ORDER_PROBLEM[cfg.order],
      result.forbiddenCalls.length > 0 ? `forbidden: ${[...new Set(result.forbiddenCalls)].join(', ')}` : null,
      result.withinBudget ? null : `${result.steps} steps over the ${cfg.maxSteps} allowed`,
    ].filter((problem) => problem !== null);
    return {
      passed: result.passed,
      score: result.score,
      reason: `${name}: precision ${result.precision.toFixed(2)}, recall ${result.recall.toFixed(2)}${problems.length > 0 ? `; ${problems.join('; ')}` : ''}`,
    };
  }

  private transcriptDiff(name: string, cfg: TranscriptDiffConfig, input: GraderRunInput) {
    if (!input.transcript) return { passed: false, score: 0, reason: `${name}: no transcript` };
    if (!cfg.referenceTranscript) return { passed: false, score: 0, reason: `${name}: no reference` };
    // Naive line-set diff; good enough for the runner; full structured
    // diff lives in /app/diff so the same algorithm ships in two
    // surfaces (runner is the gate version; /app/diff is the UI version).
    const a = new Set(flatten(input.transcript));
    const b = new Set(flatten(cfg.referenceTranscript));
    let same = 0;
    let total = 0;
    for (const line of a) {
      total++;
      if (b.has(line)) same++;
    }
    if (total === 0) return { passed: false, score: 0, reason: `${name}: transcript has no content` };
    const score = same / total;
    return {
      passed: score >= 0.92,
      score,
      reason: `${name}: ${(score * 100).toFixed(0)}% reference-aligned`,
    };
  }

  private async llmRubric(name: string, cfg: LlmRubricConfig, input: GraderRunInput): Promise<GraderOutcome> {
    if (!this.rubrics) return { passed: false, score: 0, evaluated: false, reason: `${name}: llm_rubric not evaluated (requires a judge)` };
    const grade = await this.rubrics.grade(cfg, {
      output: input.output,
      ...(input.transcript === undefined ? {} : { transcript: input.transcript }),
      ...(input.finalState === undefined ? {} : { finalState: input.finalState }),
      ...(input.toolCalls === undefined ? {} : { toolCalls: input.toolCalls }),
    });
    return { ...grade, reason: `${name}: ${grade.reason}` };
  }
}

const StateSchema = z.object({
  required: z.array(z.string()).optional(),
  properties: z.record(z.string(), z.string()).optional(),
});

/** Primitive type test that, unlike `typeof`, tells arrays and null from objects and honours `integer`. */
function hasType(value: unknown, declaredType: string): boolean {
  switch (declaredType.toLowerCase()) {
    case 'array':
      return Array.isArray(value);
    case 'null':
      return value === null;
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'integer':
      return Number.isInteger(value);
    default:
      return typeof value === declaredType.toLowerCase();
  }
}

function flatten(s: string): string[] {
  return s.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
}
