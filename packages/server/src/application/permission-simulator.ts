import type { AgentPermissions, Reach, ToolPolicy, ToolRegistry } from './execution-ports.js';
import { FULL_REACH } from '../policy/tool-authorizer.js';

/** What the tool policy would decide for one registered tool. */
export interface SimulatedToolDecision {
  tool: string;
  description: string;
  /** The reach the tool's code needs; a tool that declares none is assumed to need every reach. */
  reach: Reach;
  /** Whether the tool declares its own reach. */
  declaresReach: boolean;
  allowed: boolean;
  /** Ids of the deciding policies; empty when nothing permitted the call. */
  policies: readonly string[];
}

/** Agent id simulations are decided as: no run's agent has this hash. */
const SIMULATED_AGENT = 'permission-simulation';

/**
 * Answers "what would these permissions allow?": the decision the tool policy
 * would make on a call to each registered tool, by the same policy and the
 * same entities as a real run, without running anything.
 */
export class PermissionSimulator {
  constructor(private readonly registry: ToolRegistry, private readonly policy: ToolPolicy) {}

  simulate(organizationId: string, permissions: AgentPermissions): SimulatedToolDecision[] {
    return this.registry.list().map((tool) => {
      const decision = this.policy.decide({ organizationId, agentId: SIMULATED_AGENT, permissions, tool });
      return {
        tool: tool.name,
        description: tool.description,
        reach: tool.reach ?? FULL_REACH,
        declaresReach: tool.reach !== undefined,
        allowed: decision.allow,
        policies: decision.policies,
      };
    });
  }
}
