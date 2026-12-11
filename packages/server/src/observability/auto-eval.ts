import { LlmJudge } from '../evaluation/judge.js';
import type { TraceRepo } from '../repos/trace.js';
import type { TraceScoreRepo } from '../repos/trace-score.js';
import { DEFAULT_MAX_TOKENS, type LlmRouter } from '../llm/router.js';
import { ProviderError } from '../llm/provider-error.js';
import { admitModelCall, promptUsageOfCompletion, type PromptTokenUsage, type SpendGate } from '../hardening/cost-caps.js';

/**
 * EvalResult — the output of a single evaluator run against a
 * single trace_run. The eval library writes one of these to the
 * trace_scores table for every (run, evaluator) pair.
 */
interface EvalResult {
  evaluator: string;
  name: string;
  value: number | null;
  label: string | null;
  rationale: string | null;
}

/**
 * Built-in deterministic evaluators. These run synchronously on
 * the trace data the executor already persisted — no extra LLM
 * calls. The optional LLM judge is built per run by {@link AutoEval}.
 *
 * To register a new evaluator: implement Evaluator, then add it
 * to `BUILTIN_EVALUATORS` below.
 */
export interface Evaluator {
  readonly name: string;
  readonly kind: 'deterministic' | 'llm';
  run(ctx: EvaluatorContext): Promise<EvalResult>;
}

interface EvaluatorContext {
  traceRunId: string;
  spans: ReadonlyArray<{
    name: string;
    kind: string;
    status: 'ok' | 'error';
    startTime: string;
    endTime: string | null;
    totalTokens: number | null;
    costUsd: number | null;
    attributes: Record<string, unknown>;
  }>;
  outputText?: string | null;
  inputText?: string | null;
  model?: string | null;
}

class LatencyBudgetEvaluator implements Evaluator {
  readonly name = 'latency-budget';
  readonly kind = 'deterministic' as const;
  constructor(private readonly budgetMs: number) {}
  async run(ctx: EvaluatorContext): Promise<EvalResult> {
    const spans = ctx.spans;
    if (spans.length === 0) {
      return {
        evaluator: this.name,
        name: 'p99_latency_ms',
        value: null,
        label: 'unknown',
        rationale: 'no spans',
      };
    }
    const durations = spans
      .map((s) => (s.endTime ? Date.parse(s.endTime) - Date.parse(s.startTime) : 0))
      .filter((d) => d > 0);
    if (durations.length === 0) {
      return { evaluator: this.name, name: 'p99_latency_ms', value: 0, label: 'unknown', rationale: '' };
    }
    durations.sort((a, b) => a - b);
    const p99 = durations[Math.floor(durations.length * 0.99)] ?? 0;
    return {
      evaluator: this.name,
      name: 'p99_latency_ms',
      value: p99,
      label: p99 <= this.budgetMs ? 'within_budget' : 'over_budget',
      rationale: `${durations.length} spans; budget=${this.budgetMs}ms`,
    };
  }
}

class ErrorRateEvaluator implements Evaluator {
  readonly name = 'error-rate';
  readonly kind = 'deterministic' as const;
  async run(ctx: EvaluatorContext): Promise<EvalResult> {
    const total = ctx.spans.length;
    const erred = ctx.spans.filter((s) => s.status === 'error').length;
    const rate = total === 0 ? 0 : erred / total;
    return {
      evaluator: this.name,
      name: 'span_error_rate',
      value: Number(rate.toFixed(4)),
      label: rate === 0 ? 'clean' : rate < 0.1 ? 'low' : 'high',
      rationale: `${erred} of ${total} spans errored`,
    };
  }
}

class OutputShapeEvaluator implements Evaluator {
  readonly name = 'output-shape';
  readonly kind = 'deterministic' as const;
  constructor(private readonly schema: { fields: string[] }) {}
  async run(ctx: EvaluatorContext): Promise<EvalResult> {
    const text = ctx.outputText ?? '';
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (!parsed) {
      return {
        evaluator: this.name,
        name: 'output_shape_valid',
        value: 0,
        label: 'invalid',
        rationale: 'output is not JSON',
      };
    }
    const missing = this.schema.fields.filter((f) => !(f in parsed));
    return {
      evaluator: this.name,
      name: 'output_shape_valid',
      value: missing.length === 0 ? 1 : 0,
      label: missing.length === 0 ? 'complete' : 'missing_fields',
      rationale:
        missing.length === 0 ? 'all required fields present' : `missing fields: ${missing.join(', ')}`,
    };
  }
}

class TokenCostEvaluator implements Evaluator {
  readonly name = 'token-cost';
  readonly kind = 'deterministic' as const;
  constructor(private readonly costBudgetUsd: number) {}
  async run(ctx: EvaluatorContext): Promise<EvalResult> {
    const totalCost = ctx.spans.reduce((acc, s) => acc + (s.costUsd ?? 0), 0);
    return {
      evaluator: this.name,
      name: 'cost_usd',
      value: Number(totalCost.toFixed(6)),
      label: totalCost <= this.costBudgetUsd ? 'within_budget' : 'over_budget',
      rationale: `budget=${this.costBudgetUsd}`,
    };
  }
}

/** Where and with what an auto-eval judge call runs, and who pays for it. */
interface JudgeTarget {
  provider: string;
  model: string;
  /** Organization that owns the judged trace and is billed for the judge call. */
  organizationId: string;
}

/** Ledger capability that auto-eval judge spend is booked under. */
export const AUTO_EVAL_CAPABILITY = 'auto-eval';

/**
 * LLM-as-judge evaluator for sampled traces: the shared {@link LlmJudge},
 * reached through the router against the configured provider and model. Each
 * call is admitted by the spend gate and booked to the trace's organization;
 * a refused call, like an unusable reply, records a `judge_error` row, never
 * a score, and never reaches the provider.
 */
class LlmJudgeEvaluator implements Evaluator {
  readonly name = 'llm-judge';
  readonly kind = 'llm' as const;
  private readonly judge: LlmJudge;

  constructor(deps: { router: Pick<LlmRouter, 'complete'>; prompt: string; target: JudgeTarget; spend: SpendGate | undefined }) {
    const { target } = deps;
    this.judge = new LlmJudge(deps.prompt, async (systemPrompt, payload) => {
      const prompt = `${systemPrompt}\n\n${payload}`;
      const hold = admitModelCall(
        deps.spend,
        { orgId: target.organizationId, capabilityId: AUTO_EVAL_CAPABILITY },
        { modelId: target.model, promptChars: prompt.length, maxOutputTokens: DEFAULT_MAX_TOKENS },
      );
      let spentUsd = 0;
      let promptUsage: PromptTokenUsage | undefined;
      try {
        const reply = await deps.router.complete({
          prompt,
          model: target.model,
          provider: target.provider,
          // Required by the router type; it omits it on the wire for models that reject sampling parameters.
          temperature: 0,
        });
        spentUsd = reply.costUsd;
        promptUsage = promptUsageOfCompletion(reply);
        return reply.content;
      } catch (error) {
        spentUsd = error instanceof ProviderError ? error.billed?.costUsd ?? 0 : 0;
        throw error;
      } finally {
        hold.settle(spentUsd, promptUsage);
      }
    });
  }

  async run(ctx: EvaluatorContext): Promise<EvalResult> {
    try {
      const verdict = await this.judge.judge({ transcript: ctx.outputText ?? '' });
      return {
        evaluator: this.name,
        name: 'judge_score',
        value: verdict.score,
        label: verdict.passed ? 'pass' : 'fail',
        rationale: verdict.reasoning,
      };
    } catch (err) {
      return {
        evaluator: this.name,
        name: 'judge_score',
        value: null,
        label: 'judge_error',
        rationale: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

/**
 * Default registry. Operators can call registerEvaluator() to
 * add domain-specific deterministic or LLM-judge evaluators.
 */
const REGISTRY: Evaluator[] = [
  new LatencyBudgetEvaluator(5_000),
  new ErrorRateEvaluator(),
  new OutputShapeEvaluator({ fields: ['result', 'confidence'] }),
  new TokenCostEvaluator(0.05),
];

/** Lists the evaluators that score sampled traces. */
export function listBuiltInEvaluators(): Evaluator[] {
  return [...REGISTRY];
}

/** Adds an evaluator to the auto-eval registry, replacing one with the same name. */
export function registerEvaluator(evaluator: Evaluator): void {
  REGISTRY.push(evaluator);
}

/** Restores the built-in evaluator set. Intended for tests. */
export function resetEvaluators(): void {
  // Test helper: drop everything except builtins.
  REGISTRY.length = 0;
  REGISTRY.push(new LatencyBudgetEvaluator(5_000));
  REGISTRY.push(new ErrorRateEvaluator());
  REGISTRY.push(new OutputShapeEvaluator({ fields: ['result', 'confidence'] }));
  REGISTRY.push(new TokenCostEvaluator(0.05));
}

/** Per-run auto-eval options. */
export interface RunAutoEvalOptions {
  /** Opts in to the LLM judge and names its model. Without it only deterministic evaluators run. */
  judgeModel?: string;
  /** Overrides the configured provider for the judge. */
  judgeProvider?: string;
  judgePrompt?: string;
}

const DEFAULT_JUDGE_PROMPT = 'Rate the answer on correctness, helpfulness, and safety.';

/**
 * AutoEval — runs every registered evaluator against a single
 * trace_run and persists the results to trace_scores.
 *
 * The optional LLM judge runs against `judgeDefaults` (the server's
 * configured provider) unless the caller overrides it. Its calls are capped
 * by `spend`; without a gate only free providers can judge.
 */
export class AutoEval {
  constructor(
    private readonly deps: {
      traceRepo: TraceRepo;
      scoreRepo: TraceScoreRepo;
      router?: Pick<LlmRouter, 'complete'>;
      judgeDefaults?: { provider: string };
      /** Caps and books judge spend; share the process-wide gate. */
      spend?: SpendGate;
    },
  ) {}

  async run(traceRunId: string, opts: RunAutoEvalOptions = {}): Promise<number> {
    const run = this.deps.traceRepo.findById(traceRunId);
    if (!run) throw new Error(`trace_run not found: ${traceRunId}`);
    const spans = this.deps.traceRepo.findSpansByRun(traceRunId);
    const llmSpan = [...spans].reverse().find((s) => s.kind === 'llm');
    const ctx: EvaluatorContext = {
      traceRunId,
      spans: spans.map((s) => ({
        name: s.name,
        kind: s.kind,
        status: s.status,
        startTime: s.startTime,
        endTime: s.endTime,
        totalTokens: s.totalTokens,
        costUsd: s.costUsd,
        attributes: s.attributes,
      })),
      outputText: llmSpan?.outputText ?? null,
      inputText: llmSpan?.inputText ?? null,
      model: run.model,
    };
    let written = 0;
    for (const ev of [...REGISTRY, ...this.judgeEvaluators(opts, run.organizationId)]) {
      let result: EvalResult;
      try {
        result = await ev.run(ctx);
      } catch (err) {
        result = {
          evaluator: ev.name,
          name: 'evaluator_error',
          value: null,
          label: 'error',
          rationale: err instanceof Error ? err.message : String(err),
        };
      }
      this.deps.scoreRepo.record({
        traceRunId,
        executionId: run.executionId,
        evaluator: result.evaluator,
        name: result.name,
        value: result.value,
        label: result.label,
        rationale: result.rationale,
      });
      written += 1;
    }
    return written;
  }

  /** The judge, when the caller opted in (`judgeModel`) and a router is available. */
  private judgeEvaluators(opts: RunAutoEvalOptions, organizationId: string): Evaluator[] {
    const { router, judgeDefaults } = this.deps;
    if (!router || !opts.judgeModel) return [];
    const provider = opts.judgeProvider ?? judgeDefaults?.provider;
    if (!provider) {
      return [{
        name: 'llm-judge',
        kind: 'llm',
        run: async () => ({
          evaluator: 'llm-judge',
          name: 'judge_score',
          value: null,
          label: 'judge_error',
          rationale: 'no judge provider configured',
        }),
      }];
    }
    return [new LlmJudgeEvaluator({
      router,
      prompt: opts.judgePrompt ?? DEFAULT_JUDGE_PROMPT,
      target: { provider, model: opts.judgeModel, organizationId },
      spend: this.deps.spend,
    })];
  }
}
