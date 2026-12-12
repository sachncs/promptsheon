import { Agent, BeforeModelCallEvent, StructuredOutputError, type BaseModelConfig, type Model } from '@strands-agents/sdk';
import { invokeAgent } from '../agents/model-call.js';
import { z } from 'zod';
import { extractText } from '../agents/utils.js';
import type { AppConfig } from '@promptsheon/shared';
import { meteredModelFactory } from '../agents/spend-gated-model.js';
import type { SpendGate } from '../hardening/cost-caps.js';

/** Score at or above which a judge verdict must report `passed: true`. */
export const JUDGE_PASS_THRESHOLD = 0.5;

/** Longest slice of raw judge output kept on a {@link JudgeParseError}. */
const RAW_OUTPUT_EXCERPT_CHARS = 500;

/**
 * Output contract appended to every judge instruction. Kept in one place so
 * the parser and the prompt cannot drift apart.
 */
export const JUDGE_OUTPUT_CONTRACT =
  'Respond with a single JSON object and no other text: ' +
  '{"score": <number from 0 to 1>, "passed": <true exactly when score is at least 0.5>, "reasoning": "<short reason>"}.';

/** A validated judge decision. */
export interface JudgeVerdict {
  score: number;
  passed: boolean;
  reasoning: string;
  /** Judge calls combined into this verdict. */
  votes: number;
  /** Share of those calls that reached the verdict's pass/fail outcome, from just over 0.5 to 1. */
  agreement: number;
}

/** One judge call's decision, before votes are combined. */
type Vote = Omit<JudgeVerdict, 'votes' | 'agreement'>;

/** Builds the Strands model a judge call runs on. */
export type JudgeModelFactory = () => Model<BaseModelConfig>;

/** Raised when judge output cannot be turned into a valid, consistent result. */
export class JudgeParseError extends Error {
  constructor(message: string, public readonly rawOutput: string) {
    super(message);
    this.name = 'JudgeParseError';
  }
}

const VerdictSchema = z.object({
  score: z.number().finite().min(0).max(1),
  passed: z.boolean(),
  reasoning: z.string(),
});

/**
 * Returns every balanced top-level `{...}` span in `text`, honouring string
 * literals so braces inside strings do not end a span early. Fenced code
 * blocks and leading prose need no special handling because the object is
 * located by its braces.
 */
function balancedObjectSpans(text: string): string[] {
  const spans: string[] = [];
  let from = text.indexOf('{');
  while (from !== -1) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = from; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) {
      // A stray '{' in prose must not hide a well-formed object after it.
      from = text.indexOf('{', from + 1);
      continue;
    }
    spans.push(text.slice(from, end + 1));
    from = text.indexOf('{', end + 1);
  }
  return spans;
}

/**
 * Extracts the first JSON object in `text` that satisfies `schema`.
 *
 * Tolerates fenced code blocks and surrounding prose. Throws
 * {@link JudgeParseError} when no object parses or none matches the schema.
 */
export function parseJudgeJson<T>(text: string, schema: z.ZodType<T>): T {
  const excerpt = text.slice(0, RAW_OUTPUT_EXCERPT_CHARS);
  let firstProblem = 'no JSON object found in judge output';
  for (const span of balancedObjectSpans(text)) {
    let value: unknown;
    try {
      value = JSON.parse(span);
    } catch {
      firstProblem = 'judge output contains malformed JSON';
      continue;
    }
    const parsed = schema.safeParse(value);
    if (parsed.success) return parsed.data;
    firstProblem = `judge output failed validation: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || 'value'} ${issue.message}`).join('; ')}`;
  }
  throw new JudgeParseError(firstProblem, excerpt);
}

/**
 * Parses a judge reply into a {@link JudgeVerdict}.
 *
 * The score must lie in [0, 1] and `passed` must agree with
 * {@link JUDGE_PASS_THRESHOLD}; a contradictory pair is rejected rather than
 * guessed at, because either field alone could be the mistaken one.
 */
export function parseJudgeOutput(text: string): Vote {
  const verdict = parseJudgeJson(text, VerdictSchema);
  if (verdict.passed !== verdict.score >= JUDGE_PASS_THRESHOLD) {
    throw new JudgeParseError(
      `judge verdict is inconsistent: score ${verdict.score} with passed=${verdict.passed}`,
      text.slice(0, RAW_OUTPUT_EXCERPT_CHARS),
    );
  }
  return verdict;
}

/**
 * Combines independent judge votes into one verdict. The majority outcome
 * wins; its score is the median of the majority's scores, so the score always
 * agrees with the outcome, and its reasoning comes from the vote holding that
 * median. A split vote says so in the reasoning, which every consumer stores.
 */
export function combineVotes(votes: readonly Vote[]): JudgeVerdict {
  if (votes.length === 0 || votes.length % 2 === 0) throw new Error(`a verdict needs an odd number of votes, got ${votes.length}`);
  const passes = votes.filter((vote) => vote.passed).length;
  const passed = passes * 2 > votes.length;
  const majority = votes.filter((vote) => vote.passed === passed).sort((a, b) => a.score - b.score);
  const median = majority[Math.floor((majority.length - 1) / 2)];
  if (median === undefined) throw new Error('a majority always has a member');
  const unanimous = majority.length === votes.length;
  return {
    score: median.score,
    passed,
    reasoning: unanimous ? median.reasoning : `${majority.length} of ${votes.length} judge votes agreed. ${median.reasoning}`,
    votes: votes.length,
    agreement: majority.length / votes.length,
  };
}

/**
 * Sends one judging request, a system prompt and a payload, and returns the
 * model's reply text. Transports differ only in how they reach a model.
 */
export type JudgeTransport = (systemPrompt: string, payload: string) => Promise<string>;

/**
 * Reaches the judge model through a Strands agent. A fresh agent per call
 * keeps judgements independent of one another.
 */
export function strandsJudgeTransport(modelFactory: JudgeModelFactory): JudgeTransport {
  return async (systemPrompt, payload) => {
    const agent = new Agent({ model: modelFactory(), systemPrompt, printer: false });
    return extractText(await invokeAgent(agent, payload, { role: 'judge' }));
  };
}

/**
 * Asks a model for a reply that matches `schema`. Strands structured output
 * enforces the shape: a reply that does not match is sent back to the model
 * to correct, rather than being parsed by hand.
 */
export type StructuredTransport = <T>(systemPrompt: string, payload: string, schema: z.ZodType<T>) => Promise<T>;

/** Model calls one structured request may make, the first answer and its corrections together. */
const MAX_STRUCTURED_CALLS = 3;

/**
 * Reaches a model through a Strands agent with structured output, a fresh
 * agent per call.
 *
 * @throws JudgeParseError when no reply matching the schema came within {@link MAX_STRUCTURED_CALLS} model calls
 */
export function strandsStructuredTransport(modelFactory: JudgeModelFactory, role: string): StructuredTransport {
  return async (systemPrompt, payload, schema) => {
    const agent = new Agent({ model: modelFactory(), systemPrompt, printer: false });
    let calls = 0;
    agent.addHook(BeforeModelCallEvent, (event) => {
      calls += 1;
      if (calls > MAX_STRUCTURED_CALLS) event.cancel = true;
    });
    let result;
    try {
      result = await invokeAgent(agent, payload, { role, structuredOutputSchema: schema });
    } catch (error) {
      if (error instanceof StructuredOutputError) throw new JudgeParseError(`${role}: no reply matched the schema`, error.message);
      throw error;
    }
    const parsed = schema.safeParse(result.structuredOutput);
    if (!parsed.success) throw new JudgeParseError(`${role}: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`, JSON.stringify(result.structuredOutput) ?? '');
    return parsed.data;
  };
}

/**
 * The single LLM-as-judge implementation. Every provider-backed evaluator,
 * scorer and trace auto-eval delegates here, so prompt contract, parsing and
 * sampling policy change in one place.
 *
 * No temperature is chosen here: newer Claude models reject it. Run-to-run
 * stability comes from repeated trials, not from sampling parameters.
 */
export class LlmJudge {
  /**
   * @param votes - independent judge calls per verdict, combined by
   *   {@link combineVotes}; odd, so a majority always exists.
   */
  constructor(
    private readonly instruction: string,
    private readonly transport: JudgeTransport,
    private readonly votes = 1,
  ) {
    if (!Number.isInteger(votes) || votes < 1 || votes % 2 === 0) throw new Error(`judge votes must be an odd positive integer, got ${votes}`);
  }

  /**
   * Scores `payload` (serialised as JSON for the judge) and returns a validated
   * verdict. Every vote must parse: a verdict is never built from fewer calls
   * than it reports.
   */
  async judge(payload: object): Promise<JudgeVerdict> {
    const systemPrompt = `${this.instruction}\n\n${JUDGE_OUTPUT_CONTRACT}`;
    const body = JSON.stringify(payload);
    const replies = await Promise.all(Array.from({ length: this.votes }, () => this.transport(systemPrompt, body)));
    return combineVotes(replies.map(parseJudgeOutput));
  }
}

/**
 * Transports to Claude models for one capability, each call admitted by the
 * spend gate and billed to `organizationId` under `capabilityId`. Without a
 * gate every call is refused; on a deployment whose provider is not
 * Anthropic every call fails, naming `purpose`. When `options.signal`
 * aborts, every call stops, one in flight included.
 */
export function meteredClaudeTransports(
  config: AppConfig,
  spend: SpendGate | undefined,
  organizationId: string,
  options: { capabilityId: string; maxTokens: number; purpose: string; signal?: AbortSignal },
): (modelId: string) => JudgeTransport {
  const models = meteredClaudeModels(config, spend, organizationId, options);
  return (modelId) => strandsJudgeTransport(models(modelId));
}

/**
 * Factories of Claude models for one capability, as {@link meteredClaudeTransports}
 * uses, for callers that need more than a text reply. On a deployment whose
 * provider is not Anthropic, building a model fails, naming `purpose`.
 */
export function meteredClaudeModels(
  config: AppConfig,
  spend: SpendGate | undefined,
  organizationId: string,
  options: { capabilityId: string; maxTokens: number; purpose: string; onSpent?: (costUsd: number) => void; signal?: AbortSignal },
): (modelId: string) => JudgeModelFactory {
  const provider = config.llm.defaultProvider;
  if (provider !== 'anthropic') {
    return () => () => {
      throw new Error(`${options.purpose} run on Claude, and this deployment's provider is ${provider}`);
    };
  }
  return (modelId) => meteredModelFactory({
    config,
    injected: undefined,
    spend,
    scope: { orgId: organizationId, capabilityId: options.capabilityId },
    modelId,
    maxTokens: options.maxTokens,
    ...(options.onSpent ? { onSpent: options.onSpent } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}
