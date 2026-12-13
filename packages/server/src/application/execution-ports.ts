import type { AgentSpecification } from '@promptsheon/shared';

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

/**
 * How far code reaches outside the run: the network, the filesystem and
 * secrets, in the levels an agent specification grants. A tool declares the
 * reach its code needs; an agent's permissions cap the reach of the tools it
 * may call.
 */
export type Reach = Pick<AgentSpecification['permissions'], 'network' | 'filesystem' | 'secrets'>;

/** The reach of a tool that touches nothing outside the run: no network, filesystem or secrets. */
export const NO_REACH: Reach = { network: 'none', filesystem: 'none', secrets: 'none' };

/**
 * How sensitive the data a tool reads or returns is, from least to most. A
 * tool declares its class; a grant caps the class of the tool it grants.
 */
export const DATA_CLASSES = ['public', 'internal', 'confidential', 'restricted'] as const;

/** One of {@link DATA_CLASSES}. */
export type DataClass = typeof DATA_CLASSES[number];

/** The class assumed for a tool that does not declare its own, and the ceiling of a tool no grant caps: the most sensitive. */
export const UNCLASSIFIED: DataClass = 'restricted';

/** Registered tool definition and bounded invocation port. */
export interface ToolAdapter {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  /**
   * The reach the tool's code needs. A tool that does not declare it is
   * treated as needing every reach, so only a fully trusted agent may call it.
   */
  readonly reach?: Reach;
  /**
   * How sensitive the data the tool touches is. A tool that does not declare
   * it is treated as touching {@link UNCLASSIFIED} data.
   */
  readonly dataClass?: DataClass;
  invoke(input: Record<string, unknown>, context: ToolInvocationContext): Promise<unknown>;
}

/**
 * Narrowing check a caller adds for its own runs. It can only refuse a call
 * the tool policy allowed; it never allows one the policy refused.
 */
export interface ToolAuthorizer {
  authorize(toolName: string, organizationId: string, executionId: string): Promise<boolean> | boolean;
}

/** What an agent's run may do: the tools it declared, its reach, and whether it may invoke other agents. */
export interface AgentPermissions extends Reach {
  readonly tools: readonly string[];
  readonly delegation: boolean;
  /**
   * The most sensitive data class each named tool may touch, as a person
   * granted it. A tool with no entry has no ceiling.
   */
  readonly dataCeilings?: Readonly<Record<string, DataClass>>;
}

/** A tool call the policy decides, made by one agent's run in one organization. */
export interface ToolCallRequest {
  readonly organizationId: string;
  /** The agent making the call: its content hash. */
  readonly agentId: string;
  readonly permissions: AgentPermissions;
  readonly tool: Pick<ToolAdapter, 'name' | 'reach' | 'dataClass'>;
  /**
   * Whether untrusted content (a tool result the firewall flagged) is already
   * in the agent's context. A tainted agent may call only tools that reach
   * nothing outside the run. Absent means untainted.
   */
  readonly tainted?: boolean;
}

/** A tool policy decision and the policies that made it. */
export interface ToolDecision {
  readonly allow: boolean;
  /** Ids of the deciding policies; empty when nothing permitted the call and the default deny applied. */
  readonly policies: readonly string[];
}

/** Decides every tool call an agent's run makes. Denies by default. */
export interface ToolPolicy {
  decide(request: ToolCallRequest): ToolDecision;
}

/** One agent's run asking to invoke another agent. */
export interface AgentInvokeRequest {
  readonly organizationId: string;
  /** The invoking agent: its content hash. */
  readonly agentId: string;
  readonly permissions: AgentPermissions;
  /** The agent to invoke: its content hash and the organization it belongs to. */
  readonly target: { readonly id: string; readonly organizationId: string };
}

/** Decides whether an agent's run may invoke another agent. Denies by default. */
export interface DelegationPolicy {
  decideInvoke(request: AgentInvokeRequest): ToolDecision;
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

  /** Every registered tool, by name. */
  list(): ToolAdapter[] {
    return [...this.tools.values()].sort((left, right) => left.name.localeCompare(right.name));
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

/**
 * Metadata key of a completed node checkpoint that keeps the node's tool
 * calls, sealed, until its review verdict is marked. The calls' arguments
 * and results may carry personal data or secrets, so the value is never
 * plain text (a node that made no calls keeps an empty array, which holds
 * none), and it is erased once the run ends for good.
 */
export const REVIEW_TOOL_CALLS_KEY = 'toolCalls';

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

/**
 * What one attempt of a run has spent so far: `spentUsd` it settled (not
 * counting spend journaled by earlier attempts), and `inFlightUsd` the
 * cost-cap reservations its model calls still in flight hold. A call a cancel
 * or time limit cut off reports no usage, so it settles at its reservation
 * and counts in `spentUsd`. A reservation is a call's worst-case estimate, so
 * the sum never under-states what the attempt can have been billed.
 */
export interface AttemptSpend {
  spentUsd: number;
  inFlightUsd: number;
}

/** Durable per-step journal that lets an interrupted execution resume. */
export interface CheckpointPort {
  list(executionId: string): Promise<CheckpointEntry[]> | CheckpointEntry[];
  save(input: CheckpointSaveInput): Promise<unknown> | unknown;
}
