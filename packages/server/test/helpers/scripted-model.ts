import { Model } from '@strands-agents/sdk';
import type { BaseModelConfig, Message, ModelStreamEvent, StreamOptions, SystemPrompt, ToolSpec } from '@strands-agents/sdk';

/** Tool name the Strands SDK forces when an Agent is given `structuredOutputSchema`. */
export const STRUCTURED_OUTPUT_TOOL_NAME = 'strands_structured_output';

/** Token accounting a scripted turn reports in its metadata event. */
export interface ScriptedUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
}

/** One tool call emitted by a scripted turn. */
export interface ScriptedToolUse {
  name: string;
  input: Record<string, unknown>;
  toolUseId: string;
}

/**
 * One scripted model invocation. Blocks are emitted in the order
 * reasoning, text, tool uses. A turn with `error` throws instead of emitting.
 */
export interface ScriptedTurn {
  reasoning?: string;
  text?: string;
  toolUses?: ScriptedToolUse[];
  /** Defaults to `toolUse` when `toolUses` is non-empty, otherwise `endTurn`. */
  stopReason?: string;
  usage?: ScriptedUsage;
  /** Waits this long before emitting; aborts when `cancelSignal` fires. */
  delayMs?: number;
  /** Thrown (after any delay) instead of emitting a response. */
  error?: Error;
}

/** Snapshot of the arguments of one `stream()` call. */
export interface RecordedCall {
  messages: Message[];
  systemPrompt: SystemPrompt | undefined;
  toolSpecs: ToolSpec[];
  toolChoice: StreamOptions['toolChoice'];
}

const DEFAULT_USAGE: ScriptedUsage = { inputTokens: 10, outputTokens: 5 };

/** Turn that answers with plain text and ends the turn. */
export function textTurn(text: string, usage?: ScriptedUsage): ScriptedTurn {
  return usage ? { text, usage } : { text };
}

/** Turn that calls one tool (stop reason `toolUse`). */
export function toolUseTurn(name: string, input: Record<string, unknown>, toolUseId = `tool-${name}`): ScriptedTurn {
  return { toolUses: [{ name, input, toolUseId }] };
}

/** Turn that fails with the given error, e.g. a provider error carrying a `status`. */
export function errorTurn(error: Error): ScriptedTurn {
  return { error };
}

/** Turn that answers the SDK's forced structured-output tool with `output`. */
export function structuredOutputTurn(output: Record<string, unknown>): ScriptedTurn {
  return toolUseTurn(STRUCTURED_OUTPUT_TOOL_NAME, output, 'structured-output');
}

/**
 * Deterministic Strands model that replays a fixed script, one turn per
 * `stream()` call, and records every call for assertions.
 */
export class ScriptedModel extends Model<BaseModelConfig> {
  /** Every call received so far, in order. */
  readonly calls: RecordedCall[] = [];
  private config: BaseModelConfig;
  private next = 0;

  constructor(private readonly turns: readonly ScriptedTurn[], modelId = 'scripted-model') {
    super();
    this.config = { modelId };
  }

  /** Number of scripted turns not yet consumed. */
  get remainingTurns(): number {
    return this.turns.length - this.next;
  }

  updateConfig(modelConfig: BaseModelConfig): void {
    this.config = { ...this.config, ...modelConfig };
  }

  getConfig(): BaseModelConfig {
    return { ...this.config };
  }

  async *stream(messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    this.calls.push({
      messages: structuredClone(messages),
      systemPrompt: options?.systemPrompt,
      toolSpecs: [...(options?.toolSpecs ?? [])],
      toolChoice: options?.toolChoice,
    });
    const turn = this.turns[this.next];
    if (!turn) {
      throw new Error(`ScriptedModel script exhausted: call ${this.next + 1} but only ${this.turns.length} turn(s) scripted`);
    }
    this.next += 1;

    if (turn.delayMs) await delay(turn.delayMs, options?.cancelSignal);
    if (options?.cancelSignal?.aborted) throw new Error('scripted model invocation cancelled');
    if (turn.error) throw turn.error;

    const toolUses = turn.toolUses ?? [];
    yield { type: 'modelMessageStartEvent', role: 'assistant' };
    if (turn.reasoning !== undefined) {
      yield { type: 'modelContentBlockStartEvent' };
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'reasoningContentDelta', text: turn.reasoning } };
      yield { type: 'modelContentBlockStopEvent' };
    }
    if (turn.text !== undefined) {
      yield { type: 'modelContentBlockStartEvent' };
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'textDelta', text: turn.text } };
      yield { type: 'modelContentBlockStopEvent' };
    }
    for (const use of toolUses) {
      yield { type: 'modelContentBlockStartEvent', start: { type: 'toolUseStart', name: use.name, toolUseId: use.toolUseId } };
      yield { type: 'modelContentBlockDeltaEvent', delta: { type: 'toolUseInputDelta', input: JSON.stringify(use.input) } };
      yield { type: 'modelContentBlockStopEvent' };
    }
    yield { type: 'modelMessageStopEvent', stopReason: turn.stopReason ?? (toolUses.length > 0 ? 'toolUse' : 'endTurn') };
    const usage = turn.usage ?? DEFAULT_USAGE;
    yield {
      type: 'modelMetadataEvent',
      usage: { ...usage, totalTokens: usage.inputTokens + usage.outputTokens },
      metrics: { latencyMs: turn.delayMs ?? 0 },
    };
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('scripted model invocation cancelled'));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('scripted model invocation cancelled'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
