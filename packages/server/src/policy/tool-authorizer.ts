import type * as cedar from '@cedar-policy/cedar-wasm';
import type { AgentSpecification } from '@promptsheon/shared';
import { DATA_CLASSES, UNCLASSIFIED, type AgentInvokeRequest, type DelegationPolicy, type Reach, type ToolCallRequest, type ToolDecision, type ToolPolicy } from '../application/execution-ports.js';
import type { CedarAuthorizer } from './authorizer.js';

/** Network reach from least to most: `restricted` is an allowlisted set of hosts. */
export const NETWORK_REACH = ['none', 'restricted', 'unrestricted'] as const satisfies readonly AgentSpecification['permissions']['network'][];
/** Filesystem reach from least to most: `restricted` is named paths, `workspace` the whole workspace. */
export const FILESYSTEM_REACH = ['none', 'restricted', 'workspace'] as const satisfies readonly AgentSpecification['permissions']['filesystem'][];
/** Secret reach from least to most: `declared` is the secrets the specification names. */
export const SECRETS_REACH = ['none', 'declared'] as const satisfies readonly AgentSpecification['permissions']['secrets'][];

/** The reach assumed for a tool that does not declare its own: everything. */
export const FULL_REACH: Reach = { network: 'unrestricted', filesystem: 'workspace', secrets: 'declared' };

/** Reach as the Cedar ranks the policy compares: 0 is none, higher reaches further. */
function ranks(reach: Reach): { network: number; filesystem: number; secrets: number } {
  return {
    network: NETWORK_REACH.indexOf(reach.network),
    filesystem: FILESYSTEM_REACH.indexOf(reach.filesystem),
    secrets: SECRETS_REACH.indexOf(reach.secrets),
  };
}

function uid(type: string, id: string): cedar.EntityUidJson {
  return { __entity: { type: `promptsheon::${type}`, id } };
}

/**
 * Decides tool calls with the Cedar policy: the agent's run is an `Agent`
 * entity carrying its organization, declared tools and reach, the tool a
 * `Tool` entity carrying the reach its code needs, and the call the
 * `Tool::Call` action. The policy permits only a declared tool, in the
 * agent's organization, that reaches no further than the agent may and
 * touches data no more sensitive than its grant allows.
 */
export class CedarToolPolicy implements ToolPolicy, DelegationPolicy {
  constructor(private readonly authorizer: CedarAuthorizer) {}

  decide(request: ToolCallRequest): ToolDecision {
    const { permissions, tool } = request;
    const agent = uid('Agent', request.agentId);
    const resource = uid('Tool', tool.name);
    const result = this.authorizer.authorize({
      principal: agent,
      action: uid('Action', 'Tool::Call'),
      resource,
      context: { organizationId: request.organizationId, tainted: request.tainted ?? false },
      entities: [
        {
          uid: agent,
          attrs: {
            org: request.organizationId, tools: [...permissions.tools], delegation: permissions.delegation, ...ranks(permissions),
            // The ceiling a grant put on this tool; a tool no grant caps may touch any data.
            data: DATA_CLASSES.indexOf(permissions.dataCeilings?.[tool.name] ?? UNCLASSIFIED),
          },
          parents: [],
        },
        { uid: resource, attrs: { name: tool.name, ...ranks(tool.reach ?? FULL_REACH), data: DATA_CLASSES.indexOf(tool.dataClass ?? UNCLASSIFIED) }, parents: [] },
      ],
    });
    return { allow: result.allow, policies: result.policies };
  }

  /**
   * Decides an agent invoking another with the `Agent::Invoke` action: the
   * policy permits it only for an agent whose specification allows
   * delegation, and only for an agent of its own organization.
   */
  decideInvoke(request: AgentInvokeRequest): ToolDecision {
    const { permissions } = request;
    const principal = uid('Agent', request.agentId);
    const resource = uid('Agent', request.target.id);
    const agent = (org: string, attrs: AgentInvokeRequest['permissions']) => ({
      org, tools: [...attrs.tools], delegation: attrs.delegation, ...ranks(attrs), data: DATA_CLASSES.indexOf(UNCLASSIFIED),
    });
    // An agent invoking itself is one entity; Cedar rejects two entities with the same id.
    const entities = request.target.id === request.agentId
      ? [{ uid: principal, attrs: agent(request.organizationId, permissions), parents: [] }]
      : [
        { uid: principal, attrs: agent(request.organizationId, permissions), parents: [] },
        { uid: resource, attrs: agent(request.target.organizationId, { tools: [], delegation: false, network: 'none', filesystem: 'none', secrets: 'none' }), parents: [] },
      ];
    const result = this.authorizer.authorize({
      principal,
      action: uid('Action', 'Agent::Invoke'),
      resource,
      context: { organizationId: request.organizationId, tainted: false },
      entities,
    });
    return { allow: result.allow, policies: result.policies };
  }
}
