import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AgentSpecification } from '@promptsheon/shared';
import type { AgentSpecificationRecord } from '../repos/agent-specification.js';
import { FILESYSTEM_REACH, NETWORK_REACH, SECRETS_REACH } from '../policy/tool-authorizer.js';
import { NO_REACH, type AgentPermissions, type DelegationPolicy, type ToolAdapter, type ToolInvocationContext } from './execution-ports.js';

/** Name of the tool through which an agent that may delegate invokes another agent of its organization. */
export const DELEGATE_TOOL = 'agent.delegate';

/**
 * Deepest chain of agents invoking agents. The agent a job runs is at depth
 * 0; an agent at this depth may not delegate further.
 */
export const MAX_DELEGATION_DEPTH = 3;

/** Most input fields, and characters per field, one delegation may hand on. */
const MAX_DELEGATED_FIELDS = 32;
const MAX_DELEGATED_FIELD_CHARS = 32_000;

const DelegateInputSchema = z.strictObject({
  agentHash: z.string().regex(/^[a-f0-9]{64}$/, 'agentHash is an agent specification hash'),
  inputs: z.record(z.string().min(1).max(128), z.string().max(MAX_DELEGATED_FIELD_CHARS))
    .refine((value) => Object.keys(value).length <= MAX_DELEGATED_FIELDS, `at most ${MAX_DELEGATED_FIELDS} input fields`),
});

/** What a delegation hands back to the invoking agent. */
export interface DelegationResult {
  agentHash: string;
  status: 'completed' | 'failed' | 'cancelled';
  /** The output of each node of the invoked agent's run. */
  outputs: Record<string, string>;
  error?: string;
}

/** A delegation the policy, the depth limit, the budget or the specification's status refused. */
export class DelegationRefusedError extends Error {
  constructor(readonly reason: 'policy' | 'depth' | 'budget' | 'not-published', agentHash: string) {
    super(`delegation to ${agentHash} refused: ${reason}`);
    this.name = 'DelegationRefusedError';
  }
}

/**
 * Spend of every agent a run delegated to, shared by the whole chain so no
 * chain's delegated runs spend more than the agent the job runs may.
 */
export class DelegationBudget {
  private spentUsd = 0;
  private spentTokens = 0;

  constructor(private readonly limitUsd: number) {
    if (!Number.isFinite(limitUsd) || limitUsd < 0) throw new RangeError('a delegation budget is a non-negative amount');
  }

  /** Dollars still free for delegated runs. */
  get remainingUsd(): number {
    return Math.max(0, this.limitUsd - this.spentUsd);
  }

  /** What delegated runs have spent so far. */
  get spent(): { costUsd: number; tokens: number } {
    return { costUsd: this.spentUsd, tokens: this.spentTokens };
  }

  record(costUsd: number, tokens: number): void {
    this.spentUsd += Math.max(0, costUsd);
    this.spentTokens += Math.max(0, tokens);
  }
}

/** One run in a delegation chain: whose it is, where, how deep, and what it may do. */
export interface DelegatingRun {
  organizationId: string;
  workspaceId: string;
  executionId: string;
  agentHash: string;
  permissions: AgentPermissions;
  depth: number;
  budget: DelegationBudget;
}

/** How a delegation reads, authorizes and runs the agent it invokes. */
export interface DelegationDeps {
  /** The specification `hash` of the workspace; throws when it has none. */
  load(workspaceId: string, hash: string): Promise<AgentSpecificationRecord>;
  policy: DelegationPolicy;
  /** Runs the invoked agent as `run`, spending at most `maxCostUsd`; returns the executor's trace. */
  run(record: AgentSpecificationRecord, run: DelegatingRun, inputs: Record<string, string>, maxCostUsd: number, signal: AbortSignal): Promise<unknown>;
}

function lesser<T extends string>(order: readonly T[], left: T, right: T): T {
  const rank = Math.min(order.indexOf(left), order.indexOf(right));
  // An unknown level ranks -1, below every known one: treat it as the least reach.
  return order[Math.max(0, rank)]!;
}

/** The parts of a child's specification that bound what it may be granted. */
export type DelegatedSpecification = Pick<AgentSpecification, 'permissions'> & { capabilities: Pick<AgentSpecification['capabilities'], 'delegation'> };

/**
 * The permissions an invoked agent runs with: only what both the invoking
 * agent and the invoked agent's specification allow, so passing work on
 * can only narrow what is allowed. It may delegate further only when both
 * allow delegation and the chain is not yet at its deepest.
 */
export function narrowPermissions(parent: AgentPermissions, child: DelegatedSpecification, childDepth: number): AgentPermissions {
  const childTools = new Set(child.permissions.allowedTools);
  const delegation = parent.delegation && child.capabilities.delegation && childDepth < MAX_DELEGATION_DEPTH;
  const tools = parent.tools.filter((tool) => tool !== DELEGATE_TOOL && childTools.has(tool));
  return {
    tools: delegation ? [...tools, DELEGATE_TOOL] : tools,
    network: lesser(NETWORK_REACH, parent.network, child.permissions.network),
    filesystem: lesser(FILESYSTEM_REACH, parent.filesystem, child.permissions.filesystem),
    secrets: lesser(SECRETS_REACH, parent.secrets, child.permissions.secrets),
    delegation,
    ...(parent.dataCeilings ? { dataCeilings: parent.dataCeilings } : {}),
  };
}

const TraceOutputsSchema = z.object({
  status: z.enum(['completed', 'failed', 'cancelled']).catch('failed'),
  error: z.string().optional().catch(undefined),
  totalCost: z.number().catch(0),
  totalTokens: z.number().catch(0),
  nodeResults: z.record(z.string(), z.looseObject({ output: z.string().catch('') })).catch({}),
});

/**
 * The tool through which `run` invokes another published agent of its
 * workspace. Each call is decided by the delegation policy, refused past
 * {@link MAX_DELEGATION_DEPTH}, runs the invoked agent with
 * {@link narrowPermissions}, and spends from the chain's budget.
 */
export function delegateTool(run: DelegatingRun, deps: DelegationDeps): ToolAdapter {
  return {
    name: DELEGATE_TOOL,
    description: 'Hand a task to another published agent of this workspace and return its output. The agent runs with only the permissions both agents share.',
    inputSchema: {
      type: 'object',
      properties: {
        agentHash: { type: 'string', description: 'Hash of the published agent specification to invoke.' },
        inputs: { type: 'object', additionalProperties: { type: 'string' }, description: 'The invoked agent\'s template inputs.' },
      },
      required: ['agentHash', 'inputs'],
      additionalProperties: false,
    },
    // The invoked agent's own tool calls are decided again, each against its narrowed permissions.
    reach: NO_REACH,
    dataClass: 'internal',
    invoke: async (input: Record<string, unknown>, context: ToolInvocationContext): Promise<DelegationResult> => {
      const parsed = DelegateInputSchema.safeParse(input);
      if (!parsed.success) throw new Error(`${DELEGATE_TOOL} input is invalid: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`);
      const { agentHash, inputs } = parsed.data;
      const childDepth = run.depth + 1;
      if (childDepth > MAX_DELEGATION_DEPTH) throw new DelegationRefusedError('depth', agentHash);
      // Loading through the workspace scopes the target to the caller's tenant.
      const record = await deps.load(run.workspaceId, agentHash);
      if (record.status !== 'published') throw new DelegationRefusedError('not-published', agentHash);
      const decision = deps.policy.decideInvoke({
        organizationId: run.organizationId,
        agentId: run.agentHash,
        permissions: run.permissions,
        target: { id: agentHash, organizationId: run.organizationId },
      });
      if (!decision.allow) throw new DelegationRefusedError('policy', agentHash);
      const maxCostUsd = Math.min(record.specification.resourceBudget.maxCostUsd, run.budget.remainingUsd);
      if (maxCostUsd <= 0) throw new DelegationRefusedError('budget', agentHash);
      // A resumed run re-sending the same call reuses the same child execution id.
      const callKey = context.idempotencyKey ?? `${agentHash}:${JSON.stringify(inputs)}`;
      const child: DelegatingRun = {
        organizationId: run.organizationId,
        workspaceId: run.workspaceId,
        executionId: `${run.executionId}:delegate:${createHash('sha256').update(callKey).digest('hex').slice(0, 16)}`,
        agentHash,
        permissions: narrowPermissions(run.permissions, record.specification, childDepth),
        depth: childDepth,
        budget: run.budget,
      };
      const trace = TraceOutputsSchema.parse(await deps.run(record, child, inputs, maxCostUsd, context.signal));
      run.budget.record(trace.totalCost, trace.totalTokens);
      return {
        agentHash,
        status: trace.status,
        outputs: Object.fromEntries(Object.entries(trace.nodeResults).map(([nodeId, result]) => [nodeId, result.output])),
        ...(trace.error === undefined ? {} : { error: trace.error }),
      };
    },
  };
}
