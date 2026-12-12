import { Model, type BaseModelConfig, type Message, type ModelStreamEvent, type StreamOptions } from '@strands-agents/sdk';

/**
 * A Strands model whose every call hangs until the call is cancelled, like a
 * provider request still waiting on its answer. It records each call's
 * `cancelSignal`, so a test can tell that cancelling the work reached the
 * call in flight, and how long after the cancel the call let go.
 */
export class HangingModel extends Model<BaseModelConfig> {
  private config: BaseModelConfig = { modelId: 'claude-haiku-5-5' };
  /** The cancel signal of each call made, in order. */
  readonly signals: AbortSignal[] = [];

  updateConfig(modelConfig: BaseModelConfig): void {
    this.config = { ...this.config, ...modelConfig };
  }

  getConfig(): BaseModelConfig {
    return this.config;
  }

  /** Calls made so far. */
  get calls(): number {
    return this.signals.length;
  }

  // An async generator that never yields: the call is in flight until it is cancelled.
  // eslint-disable-next-line require-yield
  async *stream(_messages: Message[], options?: StreamOptions): AsyncIterable<ModelStreamEvent> {
    const signal = options?.cancelSignal;
    if (!signal) throw new Error('a hanging model call needs a cancel signal, or it would never end');
    this.signals.push(signal);
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
    throw new Error('the model call was cancelled');
  }
}
