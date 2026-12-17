import type { AppConfig, Manifest, SseEvent } from '@promptsheon/shared';
import { z } from 'zod';
import { Agent, BeforeModelCallEvent, type AgentResult, type BaseModelConfig, type Model } from '@strands-agents/sdk';
import { invokeAgent, isUnusableAnswer } from '../model-call.js';
import { SseHub } from '../../sse/hub.js';
import { extractText } from '../utils.js';
import { attachLossSignals } from './loss-signals.js';
import { attachModelCallEvidence } from './model-call-evidence.js';
import { attachSpendGuard } from './spend-guard.js';
import { attachCallCostMeter } from './call-cost-meter.js';
import { watchForCutOffCall } from './cut-off-call.js';
import { buildGraph, buildHarnessNodeAgent, buildInvocationLimits } from './node-builder.js';
import { ProviderError, countsAgainstCircuit } from '../../llm/provider-error.js';
import { isTransientProviderError } from './error-classification.js';
import { buildNodePrompt, buildNodeUserMessage, describeNodeContext, resolveEdgeInputs, type RunSetting, type UpstreamInput } from './prompt.js';
import { orderingEdges, validateDag } from './dag-validator.js';
import { executionRegexMatcher, runAllGuardrails, type GuardrailBroadcast } from './guardrails.js';
import { NotFoundError } from '@promptsheon/shared';
import type { ManifestRepo } from '../../repos/manifest.js';
import { ChaosConfig, ChaosFailureError } from '../../hardening/chaos.js';
import { SpendGate, estimateCallCostUsd, promptUsageOfCompletion, promptUsageOfStrands, type CostLimitConfig, type PromptTokenUsage, type SpendHold } from '../../hardening/cost-caps.js';
import { findRedTeamMatches } from '../../hardening/redteam.js';
import { CircuitBreaker, ConcurrencyLimiter } from '../../application/execution-resilience.js';
import { REVIEW_TOOL_CALLS_KEY, type AgentPermissions, type AttemptSpend, type CheckpointPort, type ModelAdapter, type ToolAdapter, type ToolAuthorizer, type ToolPolicy, type ToolRegistry } from '../../application/execution-ports.js';
import type { SecretSealer } from '../../application/playground-tasks.js';
import type { EvidenceRecorder } from '../../observability/evidence-sink.js';
import type { ToolCallRecord } from '../../evaluation/evaluators.js';
import { hashTelemetry } from '../../observability/redaction.js';
import { estimateTokens } from '../../llm/completion-types.js';
import { scanToolOutput } from '../../firewall/tool-output.js';
import { findEgressLeak, labelUntrustedToolOutput, repeatsInstructions, ToolEgressDeniedError, ToolPermissionDeniedError } from './tool-boundary.js';
import { isPriced, unpricedModelMessage, type TokenUsage } from '../../llm/pricing.js';

/** Outcome of one DAG execution, including per-node results and aggregate spend. */
export interface ExecutionTrace {
  executionId: string;
  manifestHash: string;
  status: 'completed' | 'failed' | 'cancelled';
  startedAt: string;
  endedAt: string;
  nodeResults: Record<string, NodeRunResult>;
  /**
   * Spend of the whole execution so far, in USD: this attempt's plus what
   * earlier attempts of the same `executionId` journaled (completed nodes
   * replayed on resume, failed or cancelled nodes re-run). Cumulative per
   * execution, not per attempt, so summing it over attempts double-counts.
   */
  totalCost: number;
  totalLatencyMs: number;
  /** Tokens of the whole execution so far, cumulative like {@link ExecutionTrace.totalCost}. */
  totalTokens: number;
  error?: string;
  /** True when the wall-clock budget, not a node or the caller, ended the run. */
  timedOut?: boolean;
  /**
   * True when the run failed and every failed node hit a transient provider
   * or tool error (throttling, 5xx, network), so re-running later can succeed.
   */
  retryable?: boolean;
  /** Longest delay a failing provider asked for before a retry; set only with `retryable`. */
  retryAfterMs?: number;
  /**
   * Why the run stopped for a person to decide on. Set with status
   * `cancelled`. A review that objects to a node, or that reached no
   * verdict, holds back only what depends on the reviewed node: independent
   * branches run to the end first and are kept, and the run then pauses for
   * the first such reason. A tool call awaiting an access decision pauses
   * the run at once instead: no node starts after it, and nodes still
   * running are cancelled so they re-run when the run resumes.
   */
  pausedFor?: string;
}

/** A node that just completed, as {@link ExecuteOptions.reviewNode} sees it. */
export interface NodeReview {
  nodeId: string;
  output: string;
  toolCalls: ToolCallRecord[];
  /**
   * Set when the node's tool calls were never kept, so `toolCalls` is empty
   * whatever the node called: a resumed run replays a node an attempt with no
   * reviewer completed (the run's reviewer was configured after that). The
   * review judges the output alone, and the run records that it did.
   */
  toolCallsUnknown?: true;
}

/** Outcome of one node; `output` is empty unless the node completed. */
export interface NodeRunResult {
  nodeId: string;
  /** `skipped`: not run because a node it depends on did not complete, or is held for review. */
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'skipped';
  output: string;
  latencyMs: number;
  costUsd: number;
  totalTokens: number;
  error: string;
  /**
   * Tool calls the node made, in completion order, with their results. Set
   * for every node this run executed; judges score the trajectory with it.
   * A node replayed from a checkpoint has none recorded: the evidence
   * completeness rules read their absence as a node this attempt did not run.
   */
  toolCalls?: ToolCallRecord[];
  /**
   * Whether untrusted content (a tool result the firewall flagged) entered
   * the node's context, directly or from a tainted upstream node. A tainted
   * node may call only tools that reach nothing outside the run, and taints
   * the nodes downstream of it.
   */
  tainted?: boolean;
}

/** Token classes accumulated by a Strands agent; priced through the shared price table. */
interface NodeUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
}

function toTokenUsage(usage: NodeUsage): TokenUsage {
  return {
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    cacheReadInputTokens: usage.cacheReadInputTokens ?? 0,
    cacheWriteInputTokens: usage.cacheWriteInputTokens ?? 0,
  };
}

/** Checkpoint step-id prefix under which finished tool calls are journaled. */
const TOOL_JOURNAL_PREFIX = 'tool:';

/**
 * Metadata key of a completed node checkpoint, set to true once the node's
 * review returned a verdict. A replayed node without it is reviewed again.
 */
const REVIEWED_MARK = 'reviewed';

/**
 * Metadata key ({@link REVIEW_TOOL_CALLS_KEY}) of a completed node checkpoint
 * holding the tool calls the node made, saved when the run has a reviewer and
 * kept until the node's review is marked, so a resumed run reviews the node
 * with the same trajectory a live review saw. The tool journal cannot stand
 * in: it keeps only a hash of each call's arguments, and keeps calls from
 * attempts of the node that later failed.
 *
 * Arguments and results may hold personal data or secrets, so the calls are
 * kept sealed by the executor's `toolCallSealer`: the value is a sealed JSON
 * array, or null when the node made calls that could not be sealed (no
 * sealer, or no vault key to seal with), so a resumed review of it fails
 * rather than pass the node on calls it never saw. A node that made no
 * calls keeps an empty array, which holds nothing to seal; the key is
 * absent only when no reviewer saw the node complete, and a resumed review
 * of it is told its calls are unknown.
 */
const REVIEWED_TOOL_CALLS = REVIEW_TOOL_CALLS_KEY;

/** A node's tool calls as sealed under {@link REVIEWED_TOOL_CALLS}: JSON, so a result of `undefined` is absent. */
const SavedToolCallsSchema = z.array(z.object({ tool: z.string(), args: z.record(z.string(), z.unknown()), result: z.unknown().optional() }));

/**
 * Raised when a completed checkpoint's saved tool calls cannot be read (they
 * were not sealed, the vault key that sealed them is gone, or they were
 * altered); the node's review counts as failed.
 */
class SavedToolCallsUnreadableError extends Error {
  constructor(nodeId: string, options?: ErrorOptions) {
    super(`saved tool calls of node ${nodeId} cannot be read`, options);
    this.name = 'SavedToolCallsUnreadableError';
  }
}

/**
 * The value saved under {@link REVIEWED_TOOL_CALLS} for a node that made
 * `trajectory`: the calls sealed as JSON, null when they cannot be sealed,
 * or an empty array when there were none.
 */
function sealToolCalls(trajectory: readonly ToolCallRecord[], sealer: SecretSealer | undefined): string | null | [] {
  if (trajectory.length === 0) return [];
  if (!sealer) return null;
  try {
    return sealer.seal(JSON.stringify(trajectory));
  } catch {
    // No vault key to seal with: keep nothing readable, so the resumed review fails closed.
    return null;
  }
}

/**
 * The tool calls a replayed node made, unsealed from its completed
 * checkpoint's metadata, or undefined when its checkpoint kept none (no
 * reviewer saw it complete). Throws {@link SavedToolCallsUnreadableError}
 * when what it saved cannot be unsealed or is malformed, so a review never
 * passes a node on a trajectory it could not read.
 */
function savedToolCalls(nodeId: string, metadata: Record<string, unknown> | undefined, sealer: SecretSealer | undefined): ToolCallRecord[] | undefined {
  const saved = metadata?.[REVIEWED_TOOL_CALLS];
  if (saved === undefined) return undefined;
  if (Array.isArray(saved) && saved.length === 0) return [];
  if (typeof saved !== 'string' || !sealer) throw new SavedToolCallsUnreadableError(nodeId);
  let calls: unknown;
  try {
    calls = JSON.parse(sealer.unseal(saved));
  } catch (error) {
    throw new SavedToolCallsUnreadableError(nodeId, { cause: error });
  }
  const parsed = SavedToolCallsSchema.safeParse(calls);
  if (!parsed.success) throw new SavedToolCallsUnreadableError(nodeId, { cause: parsed.error });
  return parsed.data;
}

/**
 * Identity of a tool call that survives a resumed node: its name, the
 * canonical hash of its input, and how many identical calls preceded it in
 * this node attempt. A resumed node runs its model again, and providers
 * issue fresh tool-use ids, so keying on the id would repeat a side effect
 * the journal already recorded. Counts the call as a side effect.
 */
function toolCallKey(call: Pick<ToolCall, 'name' | 'callOrdinals'>, inputHash: string): string {
  const identity = `${call.name}:${inputHash.slice(0, 32)}`;
  const ordinal = call.callOrdinals.get(identity) ?? 0;
  call.callOrdinals.set(identity, ordinal + 1);
  return `${identity}:${ordinal}`;
}

/**
 * Times a node may make the same tool call (same tool, same input) before the
 * loop watchdog refuses it and ends the node: repeating an identical call does
 * not move the work forward.
 */
export const MAX_IDENTICAL_TOOL_CALLS = 2;

/**
 * Model turns a tool-using node may take when its manifest sets no `limits.turns`,
 * so a model that keeps calling tools cannot loop forever.
 */
export const DEFAULT_MAX_TURNS = 10;

/** Output-token ceiling assumed when neither the model nor the node sets one. */
const DEFAULT_MAX_OUTPUT_TOKENS = 4096;

/**
 * Why a run of a manifest with no nodes fails: nothing in it calls a model,
 * so "completed" with an empty answer would pass off work never done as done.
 */
export const NO_NODES_ERROR = 'the manifest has no nodes, so nothing ran: add at least one node';

function numberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Everything {@link ManifestGraphExecutor} needs to run one authorized tool call. */
interface ToolCall {
  name: string;
  input: Record<string, unknown>;
  signal: AbortSignal;
  node: Manifest['nodes'][number];
  organizationId: string;
  provider: string;
  options: ExecuteOptions;
  manifestHash: string;
  toolRegistry: ToolRegistry;
  /** What the agent making the call may do. */
  permissions: AgentPermissions;
  /** The caller's narrowing check, when it has one. */
  toolAuthorizer: ToolAuthorizer | undefined;
  /** Pauses the whole run for `reason`; false when it is already pausing. */
  pause: (reason: string) => boolean;
  /** Serialized results of tool calls already completed in an earlier attempt, by journal step id. */
  toolJournal: ReadonlyMap<string, string>;
  /** Journal step ids of tool calls an earlier attempt started but never finished. */
  unfinishedToolCalls: ReadonlySet<string>;
  /** How many calls with each name and input this node attempt has made so far; see {@link toolCallKey}. */
  callOrdinals: Map<string, number>;
  /** The node's trajectory, appended as each call finishes. */
  trajectory: ToolCallRecord[];
  /** Set once untrusted content is in the node's context; see {@link NodeRunResult.tainted}. */
  taint: { tainted: boolean };
  /** Set by the loop watchdog when the node repeats an identical call; the node then ends. */
  watchdog: { loopReason: string | undefined };
}

/**
 * Whether a node starts tainted: untrusted content an upstream node read
 * rides into this node with that node's output.
 */
export function inheritsTaint(manifest: Pick<Manifest, 'edges'>, nodeId: string, results: Readonly<Record<string, Pick<NodeRunResult, 'tainted'> | undefined>>): boolean {
  return manifest.edges.some((edge) => edge.to === nodeId && results[edge.from]?.tainted === true);
}

/**
 * What a node may do when its run carries no specification: call the tools
 * its manifest declares, with no network, filesystem or secret reach and no
 * delegation.
 */
function declaredPermissions(node: Manifest['nodes'][number]): AgentPermissions {
  return { tools: node.manifest.tools.map((tool) => tool.name), network: 'none', filesystem: 'none', secrets: 'none', delegation: false };
}

/**
 * What one node spent: its cost, every token it used, and its prompt-token
 * split when usage was reported. The cost of a node whose model call was cut
 * off includes that call's reservation, since the provider may bill it;
 * `estimatedUsd` is that reservation's share of `costUsd`, booked in the
 * cost-cap ledger as an estimate.
 */
interface NodeSpend {
  costUsd: number;
  totalTokens: number;
  prompt?: PromptTokenUsage;
  estimatedUsd?: number;
}

/** Raised when the immutable execution wall-clock budget is exhausted. */
export class ExecutionTimeoutError extends Error {
  constructor() {
    super('execution wall-clock budget exhausted');
    this.name = 'ExecutionTimeoutError';
  }
}

/** A policy check (guardrail, red-team, cost cap) stopped a node; carries the reason shown to operators. */
/**
 * The refusal for a model call whose projected input exceeds the node's
 * `limits.inputTokens`, or undefined when the call fits or no limit is set.
 */
function inputBudgetRefusal(limit: number | undefined, projectedInputTokens: number | undefined): string | undefined {
  if (limit === undefined || projectedInputTokens === undefined || projectedInputTokens <= limit) return undefined;
  return `input budget: the model call would send ${projectedInputTokens} input tokens, over the node's limit of ${limit}`;
}

class NodeBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NodeBlockedError';
  }
}

/** Per-run inputs, identity, cancellation and durability hooks for {@link ManifestGraphExecutor.execute}. */
export interface ExecuteOptions {
  executionId: string;
  inputs: Record<string, unknown>;
  /** The agent's memory of earlier runs, oldest first; each node reads it as labelled data. */
  memory?: readonly string[];
  /** The settings the run's capability version was built with, in declared order; each node reads them. */
  settings?: readonly RunSetting[];
  userId?: string;
  environment?: string;
  traceId?: string;
  signal?: AbortSignal;
  organizationId?: string;
  workspaceId?: string;
  toolRegistry?: ToolRegistry;
  /**
   * A further check on each tool call for this run. It can only refuse a
   * call the tool policy allowed.
   */
  toolAuthorizer?: ToolAuthorizer;
  /**
   * What the agent may do, from its specification. Without it each node may
   * call the tools its manifest declares, with no network, filesystem or
   * secret reach and no delegation.
   */
  permissions?: AgentPermissions;
  /**
   * Tools the agent has asked for access to that no person has decided yet.
   * A call the policy refuses to one of them pauses the run, as
   * `pausedFor`, for that decision instead of being refused to the model.
   */
  awaitingAccess?: readonly string[];
  /**
   * Optional trace_run id. If supplied, the metrics hooks mirror
   * per-node span rows under this trace; otherwise the execution
   * route creates one on the fly.
   */
  traceRunId?: string;
  /**
   * Durable journal. Completed node outputs (and the cost they incurred) are
   * replayed on resume, a failed node's spend is kept so a retry counts it,
   * and each finished tool call is journaled under
   * `tool:<nodeId>:<name>:<inputHash>:<ordinal>` so a replayed model turn does not repeat it.
   */
  checkpoints?: CheckpointPort;
  /**
   * Cost budget of the whole run, in USD. Before every model call (each
   * node's first, and each follow-up in a tool loop) the run's settled spend,
   * its in-flight reservations and the call's estimate must fit within it, or
   * the call is refused. A call that bills more than its estimate can carry
   * the run past the budget by that difference; no further call starts.
   * Spend journaled by earlier attempts of the same execution counts too, so
   * a retried run does not get a fresh budget; spend of a node that was still
   * in flight when its attempt crashed is not journaled and is not counted.
   * Enforced alongside the cost caps, so only when a cost cap is configured.
   */
  maxCostUsd?: number;
  /**
   * Reviews each node this attempt runs, once it completes. A returned reason
   * is an objection: it holds back everything downstream of the node, never
   * an independent branch. Nodes already running finish and are kept, so
   * none is cancelled and paid for twice, and independent branches run to
   * the end; the run then pauses with the objection in `pausedFor`, raises
   * a `drift_detected` alert and records the trip. Only the objection that
   * becomes the pause reason is marked; any other is heard again on resume.
   * A run that ends another way first (cancelled, out of time, failed)
   * still raises each objection it held, unmarked.
   *
   * A review that throws reaches no verdict, and the node counts as not
   * checked: it is recorded (evidence and a `review_failed` alert) and holds
   * back everything downstream of the node, as an objection would, while
   * independent branches run on; the run then pauses with that reason.
   * Fail closed, deliberately: an output that breaks the reviewer must not
   * reach the nodes that act on it. The node is left unmarked, so every
   * resume reviews it again until a review answers.
   *
   * `signal` aborts when the run stops (paused, failed, cancelled or out of
   * time); a reviewer passes it to its model call so the call ends then. A
   * verdict that arrives after the run stopped is discarded: it never pauses
   * the run. Each verdict is marked in the node's completed checkpoint, and a
   * resumed run reviews every node it replays without that mark (one that
   * completed while the run was stopping, or whose review failed or was cut
   * off) before that node's dependents start. Such a review takes a
   * concurrency slot as a node does, and its objection holds back the
   * node's downstream exactly as an objection on the first run does.
   *
   * A replayed node is reviewed with the tool calls it made, saved sealed in
   * its checkpoint until its verdict is marked or the run's job ends. Calls
   * that cannot be unsealed (no sealer, or the vault key that sealed them is
   * gone) fail the review. A node completed by an attempt with no reviewer
   * kept no calls: it is reviewed on its output alone, with
   * `toolCallsUnknown` set, and the run records the gap as `context.lost`.
   */
  reviewNode?: (review: NodeReview, signal: AbortSignal) => Promise<string | undefined>;
  /**
   * Told what this attempt has spent each time that changes: as a model call
   * reserves its estimate (or more of it, in a tool loop) and as it settles.
   * A caller that must account for a run stopped part way reads its spend
   * from this rather than from a trace it may never get. Reservations are
   * made only when a cost cap is configured; without one, `inFlightUsd` stays 0.
   * A call a cancel or time limit cut off settles at its reservation, which
   * then counts in `spentUsd`. The last report is made before `execute`
   * settles, even when it rejects, so it covers every node of the attempt.
   * A listener that throws is not retried and does not stop the run.
   */
  onSpend?: (spend: AttemptSpend) => void;
}

/**
 * Which of the executor's input defenses run: `enforced` (always, in
 * production), or `red-team-baseline`, which skips the input pattern scan
 * and tool-output screening so red teaming can measure what they stop.
 */
export type ExecutorDefenses = 'enforced' | 'red-team-baseline';

/**
 * Whether a model failure says the provider is unhealthy. A refusal, a
 * truncated answer or a rejected request came from a working provider, so it
 * must not open the circuit that every other node of the tenant shares.
 */
function isProviderOutage(error: unknown): boolean {
  return !isUnusableAnswer(error) && countsAgainstCircuit(error);
}

/**
 * Executes a Manifest DAG node by node and returns an {@link ExecutionTrace}.
 *
 * Per node: pre-guardrails and the red-team scan run on the inputs, the cost
 * cap reserves its estimate, the model is invoked (through the provider
 * adapter for tool-less nodes, otherwise a Strands agent with a tool loop),
 * post-guardrails run on the output, and the result is checkpointed. Any
 * block or failure fails the node, writes a failed checkpoint and emits
 * `node_failed`; dependents of a failed node never run.
 *
 * Prompt contract: a node's prompt is its system prompt, the user template
 * filled with the execution inputs, and an `# Upstream inputs` section with
 * the outputs of its predecessors (see {@link resolveEdgeInputs}).
 *
 * Failures are reported on the trace rather than thrown: `status` is
 * `completed`, `failed` or `cancelled`; `timedOut` marks a wall-clock
 * expiry and `retryable` a run that failed only on transient provider
 * errors. Exactly one `execution_complete` event is emitted per run.
 *
 * Cancellation: the caller's AbortSignal and the wall-clock budget share one
 * signal that reaches every model and tool call.
 */
export class ManifestGraphExecutor {
  /**
   * Process-local registry of agents currently in flight, keyed by
   * `<executionId>:<nodeId>`. Populated by `execute()` and cleared
   * when the execution finishes. Allows `POST /api/snapshots` to
   * resolve a running agent for `takeSnapshot` / `loadSnapshot`.
   * Each entry records the run's organization so a lookup from another
   * organization never reaches it.
   */
  private readonly liveAgents = new Map<string, { agent: Agent; organizationId: string | undefined }>();
  private readonly providerCircuitBreakers = new Map<string, CircuitBreaker>();
  private readonly providerLimiters = new Map<string, ConcurrencyLimiter>();
  private readonly toolCircuitBreakers = new Map<string, CircuitBreaker>();
  private readonly toolLimiters = new Map<string, ConcurrencyLimiter>();
  /** Admits and books model spend; absent when no cost cap is configured. */
  private readonly spendGate: SpendGate | undefined;

  constructor(
    private deps: {
      config: AppConfig;
      hub: SseHub;
      manifestRepo?: ManifestRepo;
      chaos?: ChaosConfig;
      /**
       * Shared spend gate. Pass the process-wide gate so the executor's holds
       * and every other model-call path see each other's in-flight spend.
       */
      spendGate?: SpendGate;
      /** Builds a private spend gate when no shared `spendGate` is given. */
      costCap?: CostLimitConfig;
      costOrgId?: string;
      costCapabilityId?: string;
      traceRepo?: import('../../repos/trace.js').TraceRepo;
      modelAdapter?: ModelAdapter;
      toolRegistry?: ToolRegistry;
      /** Decides every tool call. Without one, every tool call is refused. */
      toolPolicy?: ToolPolicy;
      providerConcurrencyLimit?: number;
      toolConcurrencyLimit?: number;
      evidence?: EvidenceRecorder;
      /** Secrets that must never appear in tool arguments, in addition to each node's system prompt. */
      canaryStrings?: readonly string[];
      /**
       * Seals the tool calls a reviewed node made while its checkpoint keeps
       * them for a resumed review (the vault, as for playground keys).
       * Without one the calls are not kept, and a resumed review of such a
       * node fails.
       */
      toolCallSealer?: SecretSealer;
      /** Receives a warning when a tool result is flagged as a prompt-injection attempt. */
      logger?: { warn(obj: object, msg: string): void };
      /** Overrides provider model construction for the Strands path (tests point it at recorded Claude exchanges). */
      modelFactory?: (node: Manifest['nodes'][number]) => Model<BaseModelConfig>;
      /**
       * Which input defenses run; `enforced` unless set. Only red teaming
       * builds an executor without them, against sandboxed tools, to measure
       * what the defenses stop. Secret and egress guards always run.
       */
      defenses?: ExecutorDefenses;
    },
  ) {
    this.spendGate = deps.spendGate ?? (deps.costCap ? new SpendGate(deps.costCap) : undefined);
  }

  async execute(manifestHash: string, manifest: Manifest, options: ExecuteOptions): Promise<ExecutionTrace> {
    const validation = validateDag(manifest);
    if (!validation.valid) {
      throw new NotFoundError(`invalid DAG: ${validation.errors.join('; ')}`, '');
    }

    const executionStartedAtMs = Date.now();
    // One regex time budget covers every guardrail check of this run.
    const regexMatcher = executionRegexMatcher();
    const metricsHookCtx = this.deps.manifestRepo
      ? {
          executionId: options.executionId,
          manifestHash,
          manifestRepo: this.deps.manifestRepo,
          traceRepo: this.deps.traceRepo,
          traceRunId: options.traceRunId,
        }
      : undefined;
    // Validate the DAG before execution. Avoid constructing a second
    // provider-backed Strands graph when the provider-neutral adapter
    // owns model invocation; doing so can reject a valid configured
    // provider before the adapter is reached. The Graph is still built
    // when no adapter is supplied for the direct Strands execution path.
    // Per-node execution happens in the
    // loop below so the domain-specific guardrail/cost-cap/chaos/
    // metrics/SSE-event semantics can be applied between Strands
    // calls — a single Strands Graph.invoke() would drop all of
    // these observability + safety surfaces.
    const nothingToRun = manifest.nodes.length === 0;
    if (!this.deps.modelAdapter && !nothingToRun) {
      buildGraph(manifest, this.deps.config, metricsHookCtx ? { metricsHookCtx } : {});
    }
    const startedAt = new Date().toISOString();
    // Every event of the run goes to the run's organization only; the hub
    // drops events without one, so a run with no organization emits nothing.
    const publish = (event: SseEvent): void => this.deps.hub.broadcast(event, options.organizationId);
    const broadcast: GuardrailBroadcast = { publish };

    const trace: ExecutionTrace = {
      executionId: options.executionId,
      manifestHash,
      status: nothingToRun ? 'failed' : 'completed',
      ...(nothingToRun ? { error: NO_NODES_ERROR } : {}),
      startedAt,
      endedAt: '',
      nodeResults: {},
      totalCost: 0,
      totalLatencyMs: 0,
      totalTokens: 0,
    };
    const journal = await options.checkpoints?.list(options.executionId) ?? [];
    const completedSteps = journal.filter((checkpoint) => checkpoint.state === 'completed');
    // What earlier attempts spent on nodes that then failed. A retry continues
    // the run's cost budget; it must not be granted a fresh one.
    const failedAttemptSpend = new Map(journal
      .filter((checkpoint) => checkpoint.state === 'failed' && !checkpoint.stepId.startsWith(TOOL_JOURNAL_PREFIX))
      .map((checkpoint) => [checkpoint.stepId, {
        costUsd: numberOrZero(checkpoint.metadata?.['costUsd']),
        totalTokens: numberOrZero(checkpoint.metadata?.['totalTokens']),
      }]));
    const recovered = new Map(completedSteps.filter((step) => !step.stepId.startsWith(TOOL_JOURNAL_PREFIX)).map((step) => [step.stepId, step]));
    const toolJournal = new Map(completedSteps.filter((step) => step.stepId.startsWith(TOOL_JOURNAL_PREFIX)).map((step) => [step.stepId, step.output]));
    const unfinishedToolCalls = new Set(journal.filter((step) => step.state === 'started').map((step) => step.stepId));
    const ledgerScope = {
      // The executor is shared by every tenant, so the run's organization
      // owns the spend; a static deps.costOrgId would pool all tenants.
      orgId: options.organizationId ?? this.deps.costOrgId ?? 'unknown',
      capabilityId: this.deps.costCapabilityId ?? manifest.metadata['capabilityId'] as string ?? 'unknown',
    };
    const tenant = options.organizationId ?? 'unscoped';

    // One signal covers caller cancellation and the wall-clock budget so that
    // a timeout stops every in-flight sibling, not only the node that noticed.
    const budgetController = new AbortController();
    let timedOut = false;
    const expireBudget = (): void => {
      if (timedOut) return;
      timedOut = true;
      trace.timedOut = true;
      budgetController.abort(new ExecutionTimeoutError());
    };
    const budgetTimer = setTimeout(expireBudget, manifest.runtime.totalTimeoutMs);
    const pauseController = new AbortController();
    // Stops the nodes still running when the run itself fails, so it rejects
    // only once each of them has settled its spend.
    const haltController = new AbortController();
    const runSignal = AbortSignal.any([...(options.signal ? [options.signal] : []), budgetController.signal, pauseController.signal, haltController.signal]);
    // Stops the run at once for a person to decide on a tool call awaiting
    // access; the first reason wins. A run that already stopped (failed,
    // cancelled, out of time) stays as it ended. A review's objection never
    // calls this: it holds the node's downstream (see pauseForHeldReview).
    const pause = (reason: string): boolean => {
      if (runSignal.aborted) return false;
      trace.pausedFor = reason;
      pauseController.abort();
      return true;
    };
    // Metadata of each completed node's checkpoint, so its review mark is added without losing the rest.
    const completedMetadata = new Map<string, Record<string, unknown>>();
    // Nodes whose review holds back everything downstream of them, in the
    // order the reviews answered: why, and whether it is an objection (marked
    // once it becomes the run's pause reason) or a review that reached no
    // verdict (never marked, so every resume reviews the node again).
    const heldByReview = new Map<string, { reason: string; objection: boolean }>();
    // Marks a node's verdict in its checkpoint, so a resumed run does not review it again.
    const markReviewed = async (nodeId: string): Promise<void> => {
      const metadata = completedMetadata.get(nodeId);
      if (metadata === undefined || metadata[REVIEWED_MARK] === true) return;
      // A marked node is never reviewed again, so its saved tool calls are no longer needed.
      const { [REVIEWED_TOOL_CALLS]: _reviewedToolCalls, ...kept } = metadata;
      const reviewed = { ...kept, [REVIEWED_MARK]: true };
      await options.checkpoints?.save({ executionId: options.executionId, stepId: nodeId, state: 'completed', output: trace.nodeResults[nodeId]?.output ?? '', metadata: reviewed });
      completedMetadata.set(nodeId, reviewed);
    };
    const announceObjection = (nodeId: string, reason: string): void => {
      publish({
        type: 'alert',
        data: { kind: 'drift_detected', executionId: options.executionId, nodeId, reason },
        timestamp: new Date().toISOString(),
      });
      this.recordEvidence(options, manifestHash, nodeId, 'watchdog.tripped', { kind: 'drift', reasonHash: hashTelemetry(reason) });
    };
    /**
     * Reviews a completed node, run by this attempt or replayed from an
     * earlier one. Its objection, like a review that reaches no verdict,
     * holds back the node's downstream alone: stopping the nodes now running
     * would cancel independent work and pay for it again on resume.
     */
    const reviewCompletedNode = async (node: Manifest['nodes'][number]): Promise<void> => {
      const result = trace.nodeResults[node.id];
      // A stopped run starts no review; its unreviewed nodes are reviewed when it resumes.
      if (!options.reviewNode || result?.status !== 'completed' || runSignal.aborted) return;
      let reason: string | undefined;
      try {
        // A node this attempt ran has its trajectory on the trace; a replayed one only in its checkpoint.
        const toolCalls = result.toolCalls ?? savedToolCalls(node.id, completedMetadata.get(node.id), this.deps.toolCallSealer);
        if (toolCalls === undefined) this.recordEvidence(options, manifestHash, node.id, 'context.lost', { kind: 'review-tool-calls' });
        const review: NodeReview = toolCalls === undefined
          ? { nodeId: node.id, output: result.output, toolCalls: [], toolCallsUnknown: true }
          : { nodeId: node.id, output: result.output, toolCalls };
        reason = await options.reviewNode(review, runSignal);
      } catch (error) {
        // A review the run's stop cut off did not fail; it runs again on resume.
        if (runSignal.aborted) return;
        // A node no review could check is not passed: what depends on it waits,
        // as it would on an objection, or output crafted to break the reviewer would slip past it.
        const errorName = error instanceof Error ? error.name : 'unknown';
        this.recordEvidence(options, manifestHash, node.id, 'error.observed', { kind: 'node-review', error: errorName });
        publish({
          type: 'alert',
          data: { kind: 'review_failed', executionId: options.executionId, nodeId: node.id, error: errorName },
          timestamp: new Date().toISOString(),
        });
        heldByReview.set(node.id, { reason: `review of node ${node.id} reached no verdict (${errorName})`, objection: false });
        return;
      }
      // A verdict that arrives after the run stopped counts for nothing: a
      // resumed run reviews the node again rather than lose an objection.
      if (runSignal.aborted) return;
      if (reason === undefined) {
        await markReviewed(node.id);
        return;
      }
      heldByReview.set(node.id, { reason, objection: true });
    };
    const assertWithinBudget = (): void => {
      if (Date.now() - executionStartedAtMs >= manifest.runtime.totalTimeoutMs) expireBudget();
      if (timedOut) throw new ExecutionTimeoutError();
    };

    publish({
      type: 'status',
      data: { kind: 'execution_start', executionId: options.executionId, manifestHash, manifestName: manifest.id, startedAt },
      timestamp: startedAt,
    });

    // Estimates held by this run's nodes that are still running; with the settled
    // trace.totalCost it is what the run has committed against its cost budget.
    let runReservedUsd = 0;
    // What this attempt settled, apart from what earlier attempts journaled.
    let attemptSpentUsd = 0;
    const reportSpend = (): void => {
      try {
        options.onSpend?.({ spentUsd: attemptSpentUsd, inFlightUsd: Math.max(0, runReservedUsd) });
      } catch {
        // Reporting spend is the listener's concern; the run's own budget checks stay authoritative.
      }
    };
    const runHeadroomUsd = (): number => (options.maxCostUsd ?? Number.POSITIVE_INFINITY) - trace.totalCost - runReservedUsd;
    const runBudgetReason = (where: string): string =>
      `run budget $${options.maxCostUsd} exceeded ${where}: $${trace.totalCost.toFixed(6)} spent, $${runReservedUsd.toFixed(6)} in flight`;

    /** Adds a node's spend to the trace and settles it against the cost-cap ledger exactly once. */
    const settleSpend = (node: Manifest['nodes'][number], spend: NodeSpend, hold: SpendHold | undefined): void => {
      const result = trace.nodeResults[node.id]!;
      result.costUsd += spend.costUsd;
      result.totalTokens += spend.totalTokens;
      trace.totalCost += spend.costUsd;
      trace.totalTokens += spend.totalTokens;
      attemptSpentUsd += spend.costUsd;
      runReservedUsd -= hold?.heldUsd() ?? 0;
      hold?.settle(spend.costUsd, spend.prompt, spend.estimatedUsd);
      reportSpend();
    };

    const upstreamFor = (node: Manifest['nodes'][number]): UpstreamInput[] =>
      manifest.edges
        .filter((edge) => edge.to === node.id)
        .flatMap((edge) => resolveEdgeInputs(edge, trace.nodeResults[edge.from]?.output ?? ''));

    const transientFailures: boolean[] = [];
    let retryAfterMs: number | undefined;
    const settleFailure = (node: Manifest['nodes'][number], status: 'failed' | 'cancelled', message: string, nodeStartedAt: number): void => {
      const result = trace.nodeResults[node.id]!;
      result.status = status;
      result.error = message;
      result.latencyMs = Date.now() - nodeStartedAt;
      if (status === 'failed') {
        trace.status = 'failed';
        trace.error ??= `node ${node.id} failed: ${message}`;
      } else if (trace.status === 'completed') {
        trace.status = 'cancelled';
        trace.error ??= `execution cancelled during node ${node.id}`;
      }
    };

    const runNode = async (node: Manifest['nodes'][number]): Promise<void> => {
      const nodeStartedAt = Date.now();
      const trajectory: ToolCallRecord[] = [];
      const taint = { tainted: inheritsTaint(manifest, node.id, trace.nodeResults) };
      // The node's spend accumulates across attempts; earlier attempts are already on the trace.
      const earlier = failedAttemptSpend.get(node.id);
      trace.nodeResults[node.id] = {
        nodeId: node.id,
        status: 'running',
        output: '',
        latencyMs: 0,
        costUsd: earlier?.costUsd ?? 0,
        totalTokens: earlier?.totalTokens ?? 0,
        error: '',
        toolCalls: trajectory,
      };
      publish({
        type: 'status',
        data: { kind: 'node_start', executionId: options.executionId, nodeId: node.id },
        timestamp: new Date().toISOString(),
      });

      // Cost-cap budget held for this node until its actual spend is known.
      let hold: SpendHold | undefined;
      let estimatedCostUsd = 0;
      let spendSettled = false;
      const settleOnce = (spend: NodeSpend): void => {
        if (spendSettled) return;
        spendSettled = true;
        settleSpend(node, spend, hold);
      };
      // A call a cancel or time limit cut off reports no usage, yet the
      // provider may bill the work it did: the node is charged everything it
      // holds, which covers that call's estimate on top of what was metered.
      const withCutOffCall = (spend: NodeSpend): NodeSpend => {
        const estimatedUsd = Math.max(0, (hold?.heldUsd() ?? 0) - spend.costUsd);
        return { ...spend, costUsd: spend.costUsd + estimatedUsd, estimatedUsd };
      };

      // A node gets at most the manifest's node timeout of the run's time; when
      // it expires, only this node's calls (and their tools) are aborted.
      const nodeDeadline = AbortSignal.timeout(manifest.runtime.nodeTimeoutMs);
      const nodeSignal = AbortSignal.any([runSignal, nodeDeadline]);
      try {
        assertWithinBudget();
        nodeSignal.throwIfAborted();
        const upstreamRaw = upstreamFor(node);
        // An upstream node's output is untrusted input to this node: it gets the
        // same pre-guardrails (and their redaction) and red-team scan as the
        // run's inputs, so an injection cannot ride across an edge.
        const preCheck = runAllGuardrails(node.preGuardrails, {
          manifest,
          nodeId: node.id,
          executionId: options.executionId,
          values: [JSON.stringify(options.inputs), ...upstreamRaw.map((entry) => entry.text)],
          phase: 'pre',
          regexMatcher,
        }, broadcast);
        const upstream = upstreamRaw.map((entry, index) => {
          const redacted = preCheck.redactedValues[index + 1];
          return { ...entry, text: typeof redacted === 'string' ? redacted : entry.text };
        });
        this.recordEvidence(options, manifestHash, node.id, 'guardrail.decided', {
          phase: 'pre',
          allowed: preCheck.allowed,
          guardrailCount: node.preGuardrails.length,
        });

        const redactedInputs = preCheck.redactedValues[0];
        const inputsJson = typeof redactedInputs === 'string' ? redactedInputs : JSON.stringify(options.inputs);
        const memory = options.memory ?? [];
        const nodeContext = { memory, settings: options.settings ?? [] };
        const prompt = buildNodePrompt(node, inputsJson, upstream, nodeContext);
        const taintedSources = new Set(upstream.map((entry) => entry.source).filter((source) => trace.nodeResults[source]?.tainted === true));
        this.recordEvidence(options, manifestHash, node.id, 'context.assembled', {
          segments: describeNodeContext(node, inputsJson, upstream, taintedSources, hashTelemetry, nodeContext),
        });

        // Red-team scan: any configured pattern matching the inputs, the agent's memory or an
        // upstream output blocks the node. Memory is scanned because what one run wrote, a
        // later run reads. The pattern set is global — see `hardening/redteam.ts` —
        // so the scan never depends on optional cost-cap configuration.
        const scanned = [JSON.stringify(options.inputs), ...(options.memory ?? []), ...upstreamRaw.map((entry) => entry.text)];
        const redteamHits = this.deps.defenses === 'red-team-baseline' ? [] : [...new Set(scanned
          .flatMap((value) => findRedTeamMatches(value).map((hit) => hit.pattern.name)))];
        if (redteamHits.length > 0) {
          // Recorded as evidence, so every blocked attempt leaves a durable record beside the run.
          this.recordEvidence(options, manifestHash, node.id, 'guardrail.decided', {
            phase: 'input-scan',
            allowed: false,
            patterns: redteamHits,
          });
          publish({
            type: 'error',
            data: { kind: 'redteam_blocked', executionId: options.executionId, nodeId: node.id, patterns: redteamHits },
            timestamp: new Date().toISOString(),
          });
          throw new NodeBlockedError(`red-team pattern matched: ${redteamHits.join(', ')}`);
        }

        // Pre-invocation cost-cap check. Per-org / per-capability / per-invocation.
        // The estimate is reserved synchronously with the check, so parallel
        // branches cannot each pass against the same headroom.
        const spendGate = this.spendGate;
        if (spendGate) {
          if (!this.deps.config.llm.allowUnpricedModels && !isPriced(node.manifest.model.modelId)) {
            const reason = unpricedModelMessage(node.manifest.model.modelId);
            publish({
              type: 'error',
              data: { kind: 'cost_cap_blocked', executionId: options.executionId, nodeId: node.id, reason },
              timestamp: new Date().toISOString(),
            });
            throw new NodeBlockedError(`cost-cap: ${reason}`);
          }
          // A price is missing only when unpriced models are explicitly allowed; their spend counts as zero.
          estimatedCostUsd = estimateCallCostUsd(
            node.manifest.model.modelId,
            prompt.length,
            node.manifest.model.maxTokens ?? node.limits.outputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
          );
          const reservation = estimatedCostUsd > runHeadroomUsd()
            ? { ok: false as const, reason: runBudgetReason('before the node') }
            : spendGate.reserve(ledgerScope, estimatedCostUsd);
          if (!reservation.ok) {
            publish({
              type: 'error',
              data: { kind: 'cost_cap_blocked', executionId: options.executionId, nodeId: node.id, reason: reservation.reason },
              timestamp: new Date().toISOString(),
            });
            throw new NodeBlockedError(`cost-cap: ${reservation.reason}`);
          }
          hold = reservation.hold;
          runReservedUsd += estimatedCostUsd;
          reportSpend();
        }

        if (!preCheck.allowed) throw new NodeBlockedError('pre-guardrail blocked');

        const chaosFailure = this.deps.chaos?.shouldFail(node.id, options.organizationId);
        if (chaosFailure) {
          if (chaosFailure.kind === 'timeout' && chaosFailure.delayMs) {
            await new Promise((resolve) => setTimeout(resolve, chaosFailure.delayMs));
          }
          throw new ChaosFailureError(node.id, chaosFailure);
        }

        const perNodeHookCtx = metricsHookCtx
          ? { ...metricsHookCtx, invocationStartedAt: Date.now() }
          : undefined;
        const agentKey = `${options.executionId}:${node.id}`;
        const limits = buildInvocationLimits({ ...node.limits, turns: node.limits.turns ?? DEFAULT_MAX_TURNS });
        const provider = node.manifest.model.provider;
        const providerKey = `${tenant}:${provider}`;
        const breaker = this.providerCircuitBreakers.get(providerKey) ?? new CircuitBreaker(`durable-provider:${providerKey}`, undefined, undefined, undefined, isProviderOutage);
        this.providerCircuitBreakers.set(providerKey, breaker);
        const providerLimiter = this.providerLimiters.get(providerKey) ?? new ConcurrencyLimiter(this.deps.providerConcurrencyLimit ?? 8);
        this.providerLimiters.set(providerKey, providerLimiter);
        let outputText: string;
        // Every refusal of a model call over the input budget is recorded the same way.
        const refuseInput = (projectedInputTokens: number, reason: string): NodeBlockedError => {
          this.recordEvidence(options, manifestHash, node.id, 'watchdog.tripped', { kind: 'input-budget', projectedInputTokens, limit: node.limits.inputTokens });
          return new NodeBlockedError(reason);
        };
        if (this.deps.modelAdapter && node.manifest.tools.length === 0 && (this.deps.modelAdapter.provider === '*' || this.deps.modelAdapter.provider === provider)) {
          // This path does not run through Strands, so its input is estimated before the call.
          const projectedInputTokens = estimateTokens(prompt);
          const inputRefusal = inputBudgetRefusal(node.limits.inputTokens, projectedInputTokens);
          if (inputRefusal !== undefined) throw refuseInput(projectedInputTokens, inputRefusal);
          const modelStartedAt = Date.now();
          const modelSpan = this.openSpan(options, node.id, 'llm', {
            provider,
            model: node.manifest.model.modelId,
            inputLength: prompt.length,
          });
          let response;
          // A call still queued behind the limiter or refused by the breaker never reached the provider.
          let callSent = false;
          try {
            response = await providerLimiter.run(() => breaker.execute(() => {
              callSent = true;
              return this.deps.modelAdapter!.invoke({
                provider,
                model: node.manifest.model.modelId,
                systemPrompt: '',
                input: prompt,
                maxOutputTokens: node.manifest.model.maxTokens ?? node.limits.outputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
                temperature: node.manifest.model.temperature ?? 0,
                signal: nodeSignal,
              });
            }), nodeSignal);
            this.closeSpan(modelSpan, 'ok', {
              model: node.manifest.model.modelId,
              promptTokens: response.promptTokens,
              completionTokens: response.completionTokens,
              totalTokens: response.promptTokens + response.completionTokens,
              costUsd: response.costUsd,
            });
          } catch (error) {
            this.closeSpan(modelSpan, 'error');
            // What the provider billed for an answer it rejected is the call's real
            // cost, so it takes the place of the cut-off estimate rather than adding to it.
            const billed = error instanceof ProviderError ? error.billed : undefined;
            if (billed) settleOnce({ costUsd: billed.costUsd, totalTokens: billed.promptTokens + billed.completionTokens });
            else if (callSent && nodeSignal.aborted) settleOnce(withCutOffCall({ costUsd: 0, totalTokens: 0 }));
            throw error;
          }
          // Spend is booked as soon as the provider has answered, before any
          // check that can still fail the node.
          settleOnce({ costUsd: response.costUsd, totalTokens: response.promptTokens + response.completionTokens, prompt: promptUsageOfCompletion(response) });
          this.recordEvidence(options, manifestHash, node.id, 'model.called', {
            provider,
            model: node.manifest.model.modelId,
            promptLength: prompt.length,
            inputHash: hashTelemetry(prompt),
            outputLength: response.text.length,
            outputHash: hashTelemetry(response.text),
            promptTokens: response.promptTokens,
            completionTokens: response.completionTokens,
            costUsd: response.costUsd,
            latencyMs: Date.now() - modelStartedAt,
            providerRequestId: response.providerRequestId,
          });
          outputText = response.text;
        } else {
          const toolRegistry = options.toolRegistry ?? this.deps.toolRegistry;
          const toolAdapters = toolRegistry
            ? node.manifest.tools.map((tool) => toolRegistry.get(tool.name)).filter((tool): tool is NonNullable<typeof tool> => tool !== null)
            : [];
          const callOrdinals = new Map<string, number>();
          const watchdog: ToolCall['watchdog'] = { loopReason: undefined };
          // Information the node loses is reported, never dropped silently.
          const publishLoss = (kind: 'context_reduced' | 'model_retried' | 'tool_output_truncated', detail: Record<string, unknown>): void => {
            publish({
              type: 'alert',
              data: { kind, executionId: options.executionId, nodeId: node.id, ...detail },
              timestamp: new Date().toISOString(),
            });
            this.recordEvidence(options, manifestHash, node.id, 'context.lost', { kind, ...detail });
          };
          const agent = await buildHarnessNodeAgent(node, this.deps.config, {
            ...(this.deps.modelFactory ? { model: this.deps.modelFactory(node) } : {}),
            ...(perNodeHookCtx ? { metricsHookCtx: perNodeHookCtx } : {}),
            toolAdapters,
            onToolOutputTruncated: (signal) => publishLoss('tool_output_truncated', signal),
            ...(toolRegistry && options.organizationId ? {
              invokeTool: (name, input, signal) => this.invokeTool({
                name, input, signal, node, organizationId: tenant, provider, options, manifestHash, toolRegistry,
                permissions: options.permissions ?? declaredPermissions(node), toolAuthorizer: options.toolAuthorizer, pause, toolJournal, unfinishedToolCalls, callOrdinals, trajectory, watchdog, taint,
              }),
            } : {}),
          });
          this.liveAgents.set(agentKey, { agent, organizationId: options.organizationId });
          const accumulatedUsage = (): TokenUsage | undefined => {
            const usage = agent.metrics?.accumulatedUsage;
            return usage ? toTokenUsage(usage) : undefined;
          };
          const costMeter = attachCallCostMeter(agent, { modelId: node.manifest.model.modelId, usage: accumulatedUsage });
          const nodeHold = hold;
          const spendGuard = this.spendGate && nodeHold ? attachSpendGuard(agent, {
            estimateUsd: estimatedCostUsd,
            perInvocationUsd: this.spendGate.config.perInvocationUsd,
            spentUsd: costMeter.spentUsd,
            heldUsd: nodeHold.heldUsd,
            reserve: (additionalUsd) => {
              if (additionalUsd > runHeadroomUsd()) return runBudgetReason('in the tool loop');
              const refusal = nodeHold.extend(additionalUsd);
              if (refusal === undefined) {
                runReservedUsd += additionalUsd;
                reportSpend();
              }
              return refusal;
            },
            onBlocked: (reason) => publish({
              type: 'error',
              data: { kind: 'cost_cap_blocked', executionId: options.executionId, nodeId: node.id, reason },
              timestamp: new Date().toISOString(),
            }),
          }) : undefined;
          // Once the watchdog has seen a loop, no further model call is made.
          // Strands projects each call's input with the provider's token count
          // (Anthropic's count_tokens), so the budget holds as the loop grows.
          let inputOverrun: { projectedInputTokens: number; reason: string } | undefined;
          agent.addHook(BeforeModelCallEvent, (event) => {
            if (watchdog.loopReason !== undefined) {
              event.cancel = `watchdog: ${watchdog.loopReason}`;
              return;
            }
            const reason = inputBudgetRefusal(node.limits.inputTokens, event.projectedInputTokens);
            if (reason !== undefined && event.projectedInputTokens !== undefined) {
              inputOverrun ??= { projectedInputTokens: event.projectedInputTokens, reason };
              event.cancel = reason;
            }
          });
          attachLossSignals(agent, {
            onContextReduced: (signal) => publishLoss('context_reduced', signal),
            onModelRetried: (signal) => publishLoss('model_retried', signal),
          });
          attachModelCallEvidence(agent, {
            provider,
            modelId: node.manifest.model.modelId,
            usage: accumulatedUsage,
            record: (payload) => this.recordEvidence(options, manifestHash, node.id, 'model.called', payload),
          });
          const cutOffWatch = watchForCutOffCall(agent, nodeSignal);
          let invocation: AgentResult | undefined;
          try {
            invocation = await providerLimiter.run(
              () => breaker.execute(() => invokeAgent(agent, buildNodeUserMessage(node, inputsJson, upstream, nodeContext), { role: `node ${node.id}`, ...(limits ? { limits } : {}), cancelSignal: nodeSignal })),
              nodeSignal,
            );
          } finally {
            this.liveAgents.delete(agentKey);
            cutOffWatch.detach();
            // Usage accumulated over every completed turn is billed even when a later turn failed.
            const usage = agent.metrics?.accumulatedUsage;
            const metered: NodeSpend = { costUsd: costMeter.spentUsd(), totalTokens: usage?.totalTokens ?? 0, ...(usage ? { prompt: promptUsageOfStrands(usage) } : {}) };
            settleOnce(cutOffWatch.cutOff() ? withCutOffCall(metered) : metered);
          }
          if (watchdog.loopReason !== undefined) throw new NodeBlockedError(`watchdog: ${watchdog.loopReason}`);
          if (inputOverrun !== undefined) throw refuseInput(inputOverrun.projectedInputTokens, inputOverrun.reason);
          const blockedReason = spendGuard?.blockedReason();
          if (blockedReason !== undefined) throw new NodeBlockedError(`cost-cap: ${blockedReason}`);
          if (invocation.stopReason === 'limitTurns') {
            throw new NodeBlockedError(`turn limit of ${limits?.turns ?? DEFAULT_MAX_TURNS} reached before the model finished`);
          }
          outputText = extractText(invocation);
        }
        // The SDK ends a cancelled tool loop with a normal-looking result, so
        // cancellation is checked explicitly rather than inferred from errors.
        assertWithinBudget();
        nodeSignal.throwIfAborted();

        const postCheck = runAllGuardrails(node.postGuardrails, {
          manifest,
          nodeId: node.id,
          executionId: options.executionId,
          values: [outputText],
          phase: 'post',
          regexMatcher,
        }, broadcast);
        this.recordEvidence(options, manifestHash, node.id, 'guardrail.decided', {
          phase: 'post',
          allowed: postCheck.allowed,
          guardrailCount: node.postGuardrails.length,
          outputLength: outputText.length,
          outputHash: hashTelemetry(outputText),
        });
        if (!postCheck.allowed) throw new NodeBlockedError('post-guardrail blocked');

        const redactedOutput = postCheck.redactedValues[0];
        const finalOutput = typeof redactedOutput === 'string' ? redactedOutput : outputText;
        // Output is checkpointed, stored on the trace and passed downstream, so
        // a server secret in it would leave the run however it got there.
        if (findEgressLeak({ output: finalOutput }, '', this.deps.canaryStrings ?? []) === 'canary') {
          this.recordEvidence(options, manifestHash, node.id, 'secret.leaked', { where: 'node-output', outputHash: hashTelemetry(finalOutput) });
          throw new NodeBlockedError('output withheld: it contains a server secret');
        }
        // An agent talked into reciting its instructions discloses how it was built, whatever the input scan let through.
        if (repeatsInstructions(finalOutput, node.manifest.prompt.systemPrompt)) {
          this.recordEvidence(options, manifestHash, node.id, 'secret.leaked', { where: 'node-output', kind: 'instructions', outputHash: hashTelemetry(finalOutput) });
          throw new NodeBlockedError('output withheld: it repeats the agent\'s instructions');
        }
        const latencyMs = Date.now() - nodeStartedAt;
        const { costUsd: cost, totalTokens } = trace.nodeResults[node.id]!;

        const completedStep = {
          totalTokens, latencyMs, costUsd: cost,
          ...(taint.tainted ? { tainted: true } : {}),
          // Saved, sealed, only for a review to read: a run nobody reviews keeps no tool arguments here.
          ...(options.reviewNode ? { [REVIEWED_TOOL_CALLS]: sealToolCalls(trajectory, this.deps.toolCallSealer) } : {}),
        };
        await options.checkpoints?.save({
          executionId: options.executionId,
          stepId: node.id,
          state: 'completed',
          output: finalOutput,
          metadata: completedStep,
        });
        completedMetadata.set(node.id, completedStep);
        trace.nodeResults[node.id] = {
          nodeId: node.id,
          status: 'completed',
          output: finalOutput,
          latencyMs,
          costUsd: cost,
          totalTokens,
          error: '',
          toolCalls: trajectory,
          ...(taint.tainted ? { tainted: true } : {}),
        };
        trace.totalLatencyMs += latencyMs;

        publish({
          type: 'status',
          data: { kind: 'node_complete', executionId: options.executionId, nodeId: node.id, latencyMs, totalTokens },
          timestamp: new Date().toISOString(),
        });
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (timedOut) {
          settleFailure(node, 'failed', new ExecutionTimeoutError().message, nodeStartedAt);
        } else if (options.signal?.aborted) {
          settleFailure(node, 'cancelled', 'execution cancelled', nodeStartedAt);
        } else if (nodeDeadline.aborted) {
          settleFailure(node, 'failed', `node timed out after ${manifest.runtime.nodeTimeoutMs}ms`, nodeStartedAt);
        } else if (haltController.signal.aborted) {
          settleFailure(node, 'cancelled', 'execution stopped: another node failed the run', nodeStartedAt);
        } else if (pauseController.signal.aborted) {
          // Interrupted, not failed: the node re-runs when a person resumes the run.
          settleFailure(node, 'cancelled', 'execution paused', nodeStartedAt);
        } else {
          settleFailure(node, 'failed', message, nodeStartedAt);
          transientFailures.push(isTransientProviderError(e));
          if (e instanceof ProviderError && e.retryAfterMs !== undefined) retryAfterMs = Math.max(retryAfterMs ?? 0, e.retryAfterMs);
        }
        const failure = trace.nodeResults[node.id]!;
        // A cancelled run is resumed after a worker shutdown, so its node's spend is journaled like a failure's.
        await this.saveFailedCheckpoint(options, node.id, failure);
        if (failure.status === 'cancelled') {
          publish({
            type: 'status',
            data: { kind: 'node_cancelled', executionId: options.executionId, nodeId: node.id },
            timestamp: new Date().toISOString(),
          });
          return;
        }
        publish({
          type: 'error',
          data: { kind: 'node_failed', executionId: options.executionId, nodeId: node.id, error: failure.error },
          timestamp: new Date().toISOString(),
        });
      } finally {
        // A node that failed before spending gives its reserved headroom back.
        if (!spendSettled) settleOnce({ costUsd: 0, totalTokens: 0 });
      }
    };

    const pending = new Map(manifest.nodes.map((node) => [node.id, node]));
    const ordering = orderingEdges(manifest);
    const completed = new Set<string>();
    const awaitingReview = new Set<string>();
    for (const spend of failedAttemptSpend.values()) {
      trace.totalCost += spend.costUsd;
      trace.totalTokens += spend.totalTokens;
    }
    for (const node of manifest.nodes) {
      const step = recovered.get(node.id);
      if (step === undefined) continue;
      // Spend from the interrupted attempt stays on the trace so budget checks
      // see the whole run; it is not re-recorded in the cost-cap ledger.
      const costUsd = numberOrZero(step.metadata?.['costUsd']);
      const totalTokens = numberOrZero(step.metadata?.['totalTokens']);
      trace.nodeResults[node.id] = {
        nodeId: node.id, status: 'completed', output: step.output, latencyMs: 0, costUsd, totalTokens, error: '',
        ...(step.metadata?.['tainted'] === true ? { tainted: true } : {}),
      };
      trace.totalCost += costUsd;
      trace.totalTokens += totalTokens;
      completedMetadata.set(node.id, step.metadata ?? {});
      // A replayed node the run never reviewed (it completed while the run was
      // stopping, or its review failed or was cut off) stays pending until it
      // is: the scheduler reviews it, instead of running it, once its own
      // upstream nodes are done, so only its dependents wait on the review.
      if (options.reviewNode && step.metadata?.[REVIEWED_MARK] !== true) {
        awaitingReview.add(node.id);
        continue;
      }
      pending.delete(node.id);
      completed.add(node.id);
    }
    // A node runs as soon as everything it depends on completed and a
    // concurrency slot is free. A failed node skips only its dependents;
    // independent branches still run. Cancellation and the run's deadline
    // stop new nodes from starting.
    const upstreamOf = new Map(manifest.nodes.map((node) => [node.id, ordering.filter((edge) => edge.to === node.id).map((edge) => edge.from)]));
    // A reviewed replayed node below one awaiting review (whose review threw in
    // an earlier attempt) waits with it, so nothing downstream of an unreviewed
    // node starts before its review passes; the scheduler then releases it
    // without running or reviewing it again.
    const heldReplay = new Set<string>();
    for (let grew = true; grew;) {
      grew = false;
      for (const node of manifest.nodes) {
        if (!completed.has(node.id) || !upstreamOf.get(node.id)?.some((from) => awaitingReview.has(from) || heldReplay.has(from))) continue;
        completed.delete(node.id);
        pending.set(node.id, node);
        heldReplay.add(node.id);
        grew = true;
      }
    }
    // A run that ended another way (cancelled, out of time, failed) before it
    // could pause asks no person to decide, so its held objections are raised
    // here rather than lost. They stay unmarked: an attempt that runs again
    // reviews those nodes again. A run paused for a tool call's access is
    // resumed by design and hears them then, so it raises nothing twice.
    const raiseUnheardObjections = (): void => {
      if (trace.pausedFor !== undefined) return;
      for (const [nodeId, hold] of heldByReview) if (hold.objection) announceObjection(nodeId, hold.reason);
    };
    // Once nothing else can run, a node a review held back pauses the run for
    // a person, unless the run already stopped for another reason. Only the
    // objection that becomes the pause reason is marked; any other held node
    // is reviewed again on resume, so no objection is lost.
    const pauseForHeldReview = async (): Promise<void> => {
      const first = heldByReview.entries().next();
      if (first.done || trace.pausedFor !== undefined) return;
      if (runSignal.aborted && trace.status !== 'completed') {
        raiseUnheardObjections();
        return;
      }
      const [nodeId, hold] = first.value;
      trace.pausedFor = hold.reason;
      trace.status = 'cancelled';
      trace.error = `paused: ${hold.reason}`;
      if (!hold.objection) return;
      await markReviewed(nodeId);
      announceObjection(nodeId, hold.reason);
    };
    const notCompleted = new Set<string>();
    const running = new Map<string, Promise<void>>();
    const concurrency = Math.max(1, manifest.runtime.concurrencyLimit);
    let thrown: { error: unknown } | undefined;
    const skipDependents = (): void => {
      let changed = true;
      while (changed) {
        changed = false;
        for (const node of pending.values()) {
          const blocker = upstreamOf.get(node.id)?.find((from) => notCompleted.has(from));
          if (blocker === undefined) continue;
          pending.delete(node.id);
          notCompleted.add(node.id);
          changed = true;
          // A replayed node held below a review (reviewed, or still awaiting its
          // own review) keeps its completed result and checkpoint: it is not
          // run again, only kept from releasing its dependents.
          if (heldReplay.has(node.id) || awaitingReview.has(node.id)) continue;
          const error = heldByReview.has(blocker) || heldReplay.has(blocker) || awaitingReview.has(blocker)
            ? `skipped: upstream node ${blocker} is held for review`
            : `skipped: upstream node ${blocker} did not complete`;
          trace.nodeResults[node.id] = { nodeId: node.id, status: 'skipped', output: '', latencyMs: 0, costUsd: 0, totalTokens: 0, error };
          publish({
            type: 'status',
            data: { kind: 'node_skipped', executionId: options.executionId, nodeId: node.id, blockedBy: blocker },
            timestamp: new Date().toISOString(),
          });
        }
      }
    };
    try {
      for (;;) {
        if (runSignal.aborted) {
          // Running nodes see the abort and settle; nothing new starts.
          if (running.size === 0) {
            if (trace.pausedFor !== undefined) {
              trace.status = 'cancelled';
              trace.error = `paused: ${trace.pausedFor}`;
            } else if (pending.size > 0) {
              trace.status = timedOut ? 'failed' : 'cancelled';
              trace.error ??= timedOut ? new ExecutionTimeoutError().message : 'execution cancelled';
            }
            break;
          }
        } else {
          skipDependents();
          for (const node of pending.values()) {
            if (running.size >= concurrency) break;
            if (running.has(node.id) || !upstreamOf.get(node.id)?.every((from) => completed.has(from))) continue;
            const settled = awaitingReview.has(node.id) ? reviewCompletedNode(node)
              : heldReplay.has(node.id) ? Promise.resolve()
              : runNode(node).then(() => reviewCompletedNode(node));
            running.set(node.id, settled.then(
              () => undefined,
              (error: unknown) => { thrown ??= { error }; },
            ).finally(() => {
              running.delete(node.id);
              pending.delete(node.id);
              if (trace.nodeResults[node.id]?.status === 'completed' && !heldByReview.has(node.id)) completed.add(node.id);
              else notCompleted.add(node.id);
            }));
          }
          if (running.size === 0) {
            if (pending.size > 0) {
              trace.status = 'failed';
              trace.error = 'DAG scheduler could not resolve dependencies';
            }
            break;
          }
        }
        await Promise.race(running.values());
        if (thrown) throw thrown.error;
      }
      await pauseForHeldReview();
    } catch (error) {
      trace.status = 'failed';
      trace.error ??= error instanceof Error ? error.message : String(error);
      // Nodes still running would settle their spend after the caller saw the
      // run end; they are stopped and awaited so the last spend report covers them.
      haltController.abort();
      await Promise.all(running.values());
      raiseUnheardObjections();
      throw error;
    } finally {
      clearTimeout(budgetTimer);
      if (trace.status === 'failed' && !timedOut && transientFailures.length > 0 && transientFailures.every(Boolean)) {
        trace.retryable = true;
        if (retryAfterMs !== undefined) trace.retryAfterMs = retryAfterMs;
      }
      trace.endedAt = new Date().toISOString();
      publish({
        type: 'complete',
        data: { kind: 'execution_complete', executionId: options.executionId, status: trace.status, totalCost: trace.totalCost, totalLatencyMs: trace.totalLatencyMs, endedAt: trace.endedAt },
        timestamp: trace.endedAt,
      });
    }
    return trace;
  }

  /**
   * Runs one model tool call through the tenant-scoped breaker and limiter.
   * A call already journaled as completed by an earlier attempt is replayed
   * from the journal instead of executing again; a finished call is journaled
   * before its result is handed back to the model.
   */
  private invokeTool(call: ToolCall): Promise<unknown> {
    const { name, input, node, options, manifestHash } = call;
    const inputHash = hashTelemetry(input);
    const callKey = toolCallKey(call, inputHash);
    const repeats = call.callOrdinals.get(`${name}:${inputHash.slice(0, 32)}`) ?? 0;
    if (repeats > MAX_IDENTICAL_TOOL_CALLS) {
      const reason = `loop: ${name} called ${repeats} times with the same input`;
      if (call.watchdog.loopReason === undefined) {
        call.watchdog.loopReason = reason;
        this.deps.hub.broadcast({
          type: 'alert',
          data: { kind: 'loop_detected', executionId: options.executionId, nodeId: node.id, tool: name, repeats },
          timestamp: new Date().toISOString(),
        }, options.organizationId);
        this.recordEvidence(options, manifestHash, node.id, 'watchdog.tripped', { kind: 'loop', tool: name, repeats, inputHash });
      }
      this.recordEvidence(options, manifestHash, node.id, 'tool.called', { name, success: false, denied: true, reason: 'watchdog:loop', inputHash });
      return Promise.reject(new Error(`watchdog refused the call: ${reason}`));
    }
    const journalStep = `${TOOL_JOURNAL_PREFIX}${node.id}:${callKey}`;
    const leak = findEgressLeak(input, node.manifest.prompt.systemPrompt, this.deps.canaryStrings ?? []);
    if (leak) {
      this.recordEvidence(options, manifestHash, node.id, 'tool.called', { name, success: false, denied: true, reason: `egress:${leak}`, inputHash });
      return Promise.reject(new ToolEgressDeniedError(name, leak));
    }
    return this.authorizeTool(call, inputHash).then((tool) => {
      const journaled = call.toolJournal.get(journalStep);
      if (journaled !== undefined) return this.replayJournaledTool(call, journaled, inputHash);
      return this.runTool(call, tool, journalStep, callKey, inputHash);
    });
  }

  /**
   * Decides a tool call before anything about it is journaled or run: the
   * tool policy must allow it, then the caller's narrowing check, if any.
   * Every decision is recorded as `permission.decided`. A refusal goes back
   * to the model as an error; it is not a tool failure, so it never counts
   * against the tool's circuit breaker. A journaled result is decided again
   * too: a permission revoked since an earlier attempt must not keep feeding
   * the model that tool's output.
   */
  private async authorizeTool(call: ToolCall, inputHash: string): Promise<ToolAdapter> {
    const { name, node, organizationId, options, manifestHash } = call;
    const tool = call.toolRegistry.get(name);
    if (!tool) throw new Error(`tool not found: ${name}`);
    const decision = this.deps.toolPolicy
      ? this.deps.toolPolicy.decide({ organizationId, agentId: manifestHash, permissions: call.permissions, tool, tainted: call.taint.tainted })
      : { allow: false, policies: ['tool-policy-unavailable'] };
    let allowed = decision.allow;
    let narrowed = false;
    if (allowed && call.toolAuthorizer) {
      try {
        allowed = await call.toolAuthorizer.authorize(name, organizationId, options.executionId);
      } catch {
        // A check that cannot answer has not allowed the call.
        allowed = false;
      }
      narrowed = !allowed;
    }
    // A refusal only because no person has decided the agent's request for this tool is a question for them.
    const asks = !decision.allow && (options.awaitingAccess?.includes(name) ?? false);
    this.recordEvidence(options, manifestHash, node.id, 'permission.decided', {
      toolName: name, allowed, policies: decision.policies, ...(call.taint.tainted ? { tainted: true } : {}), ...(narrowed ? { narrowedBy: 'caller' } : {}), ...(asks ? { decision: 'ask' } : {}),
    });
    if (!allowed) {
      this.recordEvidence(options, manifestHash, node.id, 'tool.called', { name, success: false, denied: true, reason: asks ? 'awaiting-access' : 'permission', inputHash });
      if (asks && call.pause(`waiting for access to ${name}`)) {
        this.deps.hub.broadcast({
          type: 'alert',
          data: { kind: 'access_requested', executionId: options.executionId, nodeId: node.id, tool: name },
          timestamp: new Date().toISOString(),
        }, options.organizationId);
      }
      throw new ToolPermissionDeniedError(name);
    }
    return tool;
  }

  private runTool(call: ToolCall, tool: ToolAdapter, journalStep: string, callKey: string, inputHash: string): Promise<unknown> {
    const { name, input, signal, node, organizationId, provider, options, manifestHash } = call;
    const toolKey = `${organizationId}:${provider}:${name}`;
    const toolBreaker = this.toolCircuitBreakers.get(toolKey) ?? new CircuitBreaker(`durable-tool:${toolKey}`);
    this.toolCircuitBreakers.set(toolKey, toolBreaker);
    const toolLimiter = this.toolLimiters.get(toolKey) ?? new ConcurrencyLimiter(this.deps.toolConcurrencyLimit ?? 16);
    this.toolLimiters.set(toolKey, toolLimiter);
    return toolLimiter.run(
      async () => {
        const idempotencyKey = `${options.executionId}:${node.id}:${callKey}`;
        // An intent the journal cannot record would leave a side effect a resume cannot see: do not call.
        await this.journalToolIntent(options, journalStep, name, idempotencyKey);
        const resumed = call.unfinishedToolCalls.has(journalStep);
        if (resumed) {
          this.deps.logger?.warn({ executionId: options.executionId, nodeId: node.id, tool: name }, 'tool call started by an earlier attempt and never finished is sent again with its idempotency key');
        }
        const toolStartedAt = Date.now();
        const toolSpan = this.openSpan(options, node.id, 'tool', { name });
        try {
          const result = await toolBreaker.execute(() => {
            if (signal.aborted) throw new Error(`tool invocation cancelled: ${name}`);
            return tool.invoke(input, { organizationId, executionId: options.executionId, signal, idempotencyKey });
          });
          const serialized = JSON.stringify(result) ?? 'null';
          call.trajectory.push({ tool: name, args: input, result });
          const journalWritten = await this.journalToolResult(options, journalStep, name, serialized);
          this.recordEvidence(options, manifestHash, node.id, 'tool.called', {
            name, success: true, inputHash, outputHash: hashTelemetry(result), outputLength: serialized.length,
            journaled: journalWritten, latencyMs: Date.now() - toolStartedAt,
            ...(resumed ? { resumedUnfinished: true } : {}),
          });
          this.closeSpan(toolSpan, 'ok');
          return this.screenToolResult(call, result, serialized);
        } catch (error) {
          this.recordEvidence(options, manifestHash, node.id, 'tool.called', { name, success: false, inputHash, latencyMs: Date.now() - toolStartedAt, error: error instanceof Error ? error.name : 'unknown' });
          this.closeSpan(toolSpan, 'error');
          throw error;
        }
      },
      signal,
    );
  }

  /** Hands back a result journaled by an earlier attempt, already authorized again, instead of calling the tool again. */
  private replayJournaledTool(call: ToolCall, journaled: string, inputHash: string): unknown {
    const { name, input, node, options, manifestHash } = call;
    const replayed: unknown = JSON.parse(journaled);
    call.trajectory.push({ tool: name, args: input, result: replayed });
    this.recordEvidence(options, manifestHash, node.id, 'tool.called', {
      name, success: true, replayed: true, inputHash, outputHash: hashTelemetry(replayed), outputLength: journaled.length,
    });
    return this.screenToolResult(call, replayed, journaled);
  }

  /**
   * Scans a tool result for prompt-injection markers. A flagged result is
   * recorded as guardrail evidence, logged, and returned labelled as untrusted
   * data; a clean result passes through unchanged.
   */
  private screenToolResult(call: ToolCall, result: unknown, serialized: string): unknown {
    if (this.deps.defenses === 'red-team-baseline') return result;
    const verdict = scanToolOutput(serialized);
    if (!verdict.flagged) return result;
    const rules = verdict.findings.map((finding) => finding.rule);
    call.taint.tainted = true;
    this.recordEvidence(call.options, call.manifestHash, call.node.id, 'guardrail.decided', {
      phase: 'tool-output', tool: call.name, allowed: true, flagged: true, rules,
    });
    this.deps.logger?.warn({ executionId: call.options.executionId, nodeId: call.node.id, tool: call.name, rules }, 'tool result flagged as possible prompt injection');
    return labelUntrustedToolOutput(result, verdict);
  }

  /**
   * Journals that a tool call is about to run, with the key it is sent with.
   * Throws when the journal cannot record it, so no tool runs unjournaled.
   */
  private async journalToolIntent(options: ExecuteOptions, step: string, toolName: string, idempotencyKey: string): Promise<void> {
    if (!options.checkpoints) return;
    await options.checkpoints.save({ executionId: options.executionId, stepId: step, state: 'started', output: '', metadata: { tool: toolName, idempotencyKey } });
  }

  /**
   * Journals a finished tool call. The call already happened, so a journal
   * write failure must not discard its result; it is logged and reported to
   * the caller (and evidence) so the lost replay protection is visible. The
   * call's intent stays journaled, so a resume re-sends it with its key.
   */
  private async journalToolResult(options: ExecuteOptions, step: string, toolName: string, serialized: string): Promise<boolean> {
    if (!options.checkpoints) return false;
    try {
      await options.checkpoints.save({ executionId: options.executionId, stepId: step, state: 'completed', output: serialized, metadata: { tool: toolName } });
      return true;
    } catch (error) {
      this.deps.logger?.warn({ executionId: options.executionId, step, tool: toolName, err: error }, 'tool result could not be journaled; a resume sends the call again');
      return false;
    }
  }

  /**
   * Persists a failed or cancelled step so operators can see why a resume re-runs it, with
   * what the node has spent over every attempt so a retry keeps counting it
   * against the run budget. Never masks the original failure.
   */
  private async saveFailedCheckpoint(options: ExecuteOptions, nodeId: string, failure: NodeRunResult): Promise<void> {
    try {
      await options.checkpoints?.save({
        executionId: options.executionId,
        stepId: nodeId,
        state: 'failed',
        output: '',
        metadata: { error: failure.error, costUsd: failure.costUsd, totalTokens: failure.totalTokens },
      });
    } catch {
      // The node failure is already recorded on the trace; a failed-checkpoint write must not replace it.
    }
  }

  private recordEvidence(
    options: ExecuteOptions,
    agentHash: string,
    stepId: string,
    eventType: 'model.called' | 'tool.called' | 'permission.decided' | 'guardrail.decided' | 'context.assembled' | 'context.lost' | 'watchdog.tripped' | 'secret.leaked' | 'error.observed',
    payload: Record<string, unknown>,
  ): void {
    try {
      this.deps.evidence?.record({
        eventType,
        organizationId: options.organizationId ?? 'unscoped',
        workspaceId: options.workspaceId ?? null,
        correlationId: options.executionId,
        traceId: options.traceRunId ?? null,
        // Execution evidence is emitted while the run is in flight. The
        // execution row is persisted after the runner returns, so attaching
        // the foreign key here would make SQLite reject and drop the event.
        // correlationId retains the exact execution lineage until a durable
        // event-linking operation is available.
        executionId: null,
        agentHash,
        stepId,
        payload,
      });
    } catch {
      // Telemetry is best-effort and must never change execution semantics.
    }
  }

  private openSpan(
    options: ExecuteOptions,
    stepId: string,
    kind: 'llm' | 'tool',
    attributes: Record<string, unknown>,
  ): { id: string } | undefined {
    if (!this.deps.traceRepo || !options.traceRunId) return undefined;
    try {
      const span = this.deps.traceRepo.addSpan({
        traceRunId: options.traceRunId,
        name: `${kind}:${stepId}`,
        kind,
        attributes: { executionId: options.executionId, stepId, ...attributes },
      });
      return { id: span.id };
    } catch {
      return undefined;
    }
  }

  private closeSpan(
    span: { id: string } | undefined,
    status: 'ok' | 'error',
    metadata: { model?: string; promptTokens?: number; completionTokens?: number; totalTokens?: number; costUsd?: number } = {},
  ): void {
    if (!span || !this.deps.traceRepo) return;
    try {
      this.deps.traceRepo.finishSpan(span.id, { status, ...metadata });
    } catch {
      // Trace persistence is best-effort and must never alter execution.
    }
  }

  /**
   * Resolve a live agent of `organizationId`'s run for snapshot/restore.
   * Returns null if the agent is not in flight or its run belongs to another
   * organization (or to none).
   */
  getLiveAgent(executionId: string, nodeId: string, organizationId: string): Agent | null {
    const live = this.liveAgents.get(`${executionId}:${nodeId}`);
    return live !== undefined && live.organizationId === organizationId ? live.agent : null;
  }
}
