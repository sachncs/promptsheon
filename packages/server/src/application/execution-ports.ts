/** Provider-neutral request passed to a model adapter. */
export interface ModelRequest {
  provider?: string;
  model: string;
  systemPrompt: string;
  input: string;
  maxOutputTokens: number;
  temperature: number;
  signal: AbortSignal;
}

/** Provider-neutral model response with normalized accounting. */
export interface ModelResponse {
  text: string;
  /** Total prompt tokens, including prompt-cache reads and writes. */
  promptTokens: number;
  completionTokens: number;
  /** Prompt tokens served from the prompt cache, when the provider reports them. */
  cacheReadTokens?: number;
  /** Prompt tokens written to the prompt cache, when the provider reports them. */
  cacheWriteTokens?: number;
  costUsd: number;
  providerRequestId?: string;
}

/** Adapter boundary for every model provider. */
export interface ModelAdapter {
  readonly provider: string;
  invoke(request: ModelRequest): Promise<ModelResponse>;
}

/** Provider-neutral tool invocation context. */
export interface ToolInvocationContext {
  organizationId: string;
  executionId: string;
  signal: AbortSignal;
  /**
   * Stable key (`executionId:nodeId:name:inputHash:ordinal`) identifying one
   * model tool call. It does not change when a resumed node re-runs its model.
   * The executor journals the call's intent before invoking the tool, so a
   * crash after the tool's side effect but before its result was journaled
   * re-sends the call with the same key. A tool with side effects must
   * deduplicate on it.
   */
  idempotencyKey?: string;
}

/** Registered tool definition and bounded invocation port. */
export interface ToolAdapter {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  invoke(input: Record<string, unknown>, context: ToolInvocationContext): Promise<unknown>;
}

/** Permission boundary evaluated before a tool can be invoked. */
export interface ToolAuthorizer {
  authorize(toolName: string, organizationId: string, executionId: string): Promise<boolean> | boolean;
}

/** In-process registry that keeps tool lookup and authorization in one port. */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolAdapter>();

  constructor(private readonly maxTools = 256) {
    if (!Number.isInteger(maxTools) || maxTools < 1) throw new Error('maxTools must be positive');
  }

  register(tool: ToolAdapter): void {
    if (!this.tools.has(tool.name) && this.tools.size >= this.maxTools) throw new Error('tool registry capacity exceeded');
    if (this.tools.has(tool.name)) throw new Error(`tool already registered: ${tool.name}`);
    this.tools.set(tool.name, tool);
  }

  get(name: string): ToolAdapter | null {
    return this.tools.get(name) ?? null;
  }

  async invoke(name: string, input: Record<string, unknown>, context: ToolInvocationContext, authorizer: ToolAuthorizer): Promise<unknown> {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`tool not found: ${name}`);
    if (!(await authorizer.authorize(name, context.organizationId, context.executionId))) throw new Error(`tool permission denied: ${name}`);
    if (context.signal.aborted) throw new Error(`tool invocation cancelled: ${name}`);
    return tool.invoke(input, context);
  }
}

/**
 * State of a journaled step: `started` marks a tool call recorded before it
 * ran and not yet finished; `completed` and `failed` are final for the attempt.
 */
export type CheckpointState = 'started' | 'completed' | 'failed';

/** One persisted execution step, as returned by a {@link CheckpointPort}. */
export interface CheckpointEntry {
  stepId: string;
  state: CheckpointState;
  output: string;
  /** Step accounting (`totalTokens`, `costUsd`, ...) saved with the checkpoint. */
  metadata?: Record<string, unknown>;
}

/** Input for persisting one execution step. */
export interface CheckpointSaveInput {
  executionId: string;
  stepId: string;
  state: CheckpointState;
  output: string;
  metadata: Record<string, unknown>;
}

/** Durable per-step journal that lets an interrupted execution resume. */
export interface CheckpointPort {
  list(executionId: string): Promise<CheckpointEntry[]> | CheckpointEntry[];
  save(input: CheckpointSaveInput): Promise<unknown> | unknown;
}
