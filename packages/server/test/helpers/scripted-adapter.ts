import type { ModelAdapter, ModelRequest, ModelResponse } from '../../src/application/execution-ports.js';

/** A queued adapter outcome: a response (partial fields are filled) or an error to throw. */
export type ScriptedAdapterStep = Partial<ModelResponse> | Error;

/**
 * {@link ModelAdapter} that returns queued responses or throws queued errors
 * in order, recording each request. Throws when the queue is exhausted.
 */
export class ScriptedAdapter implements ModelAdapter {
  /** Every request received so far, in order. */
  readonly requests: ModelRequest[] = [];
  private next = 0;

  constructor(private readonly steps: readonly ScriptedAdapterStep[], readonly provider = 'scripted') {}

  async invoke(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const step = this.steps[this.next];
    if (step === undefined) {
      throw new Error(`ScriptedAdapter script exhausted: call ${this.next + 1} but only ${this.steps.length} step(s) scripted`);
    }
    this.next += 1;
    if (step instanceof Error) throw step;
    return { text: '', promptTokens: 1, completionTokens: 1, costUsd: 0, ...step };
  }
}
