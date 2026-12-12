/** Provider-neutral completion vocabulary shared by the router, stream parsers and gateway. */

/** Why a model stopped generating, normalised across providers. */
export type LlmStopReason =
  | 'end_turn'
  | 'stop_sequence'
  | 'max_tokens'
  | 'tool_use'
  | 'refusal'
  | 'content_filter'
  | 'pause_turn'
  | 'other';

/**
 * One turn of a conversation sent to a model. System instructions travel
 * separately (see `LlmCompleteRequest.system`), so a turn is only ever the
 * user's or the model's.
 */
export interface ChatTurn {
  readonly role: 'user' | 'assistant';
  readonly content: string;
}

/** True when the model finished on its own, so the output is complete and cacheable. */
export function isNormalStop(reason: LlmStopReason): boolean {
  return reason === 'end_turn' || reason === 'stop_sequence';
}

/** One increment of streamed output. The final chunk has `done: true` and carries usage. */
export interface LlmStreamChunk {
  text: string;
  done?: boolean;
  /** Total prompt tokens, including prompt-cache reads and writes. */
  promptTokens?: number;
  completionTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  stopReason?: LlmStopReason;
  /**
   * Set on a final chunk whose token counts are character estimates (see
   * {@link estimateTokens}) rather than provider-reported usage.
   */
  usageEstimated?: boolean;
}

/**
 * Rough token estimator (~4 chars per token) for providers that report no
 * usage. Counts it produces must be reported as estimated (`usageEstimated`).
 */
export function estimateTokens(text: string): number {
  return text ? Math.ceil(text.length / 4) : 0;
}

/** Normalises an Anthropic `stop_reason`; unknown or absent values become `other`. */
export function mapAnthropicStopReason(raw: string | null | undefined): LlmStopReason {
  switch (raw) {
    case 'end_turn':
    case 'stop_sequence':
    case 'max_tokens':
    case 'tool_use':
    case 'refusal':
    case 'pause_turn':
      return raw;
    // The output budget and the context window are both "ran out of room".
    case 'model_context_window_exceeded':
      return 'max_tokens';
    default:
      return 'other';
  }
}

/** Normalises an OpenAI `finish_reason`. */
export function mapOpenAiFinishReason(raw: string | null | undefined): LlmStopReason {
  switch (raw) {
    case 'stop':
      return 'end_turn';
    case 'length':
      return 'max_tokens';
    case 'content_filter':
      return 'content_filter';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    default:
      return 'other';
  }
}

/** Normalises a Bedrock Converse `stopReason`. */
export function mapBedrockStopReason(raw: string | null | undefined): LlmStopReason {
  switch (raw) {
    case 'end_turn':
    case 'stop_sequence':
    case 'max_tokens':
    case 'tool_use':
      return raw;
    case 'content_filtered':
    case 'guardrail_intervened':
      return 'content_filter';
    default:
      return 'other';
  }
}

/**
 * Newer Claude models (the 5.x family) reject sampling parameters such as
 * `temperature`; sending one is a 400, so callers must omit it.
 */
export function rejectsSamplingParameters(modelId: string): boolean {
  return /claude-(?:haiku|sonnet|opus)-5(?:[-.:]|$)/.test(modelId);
}
