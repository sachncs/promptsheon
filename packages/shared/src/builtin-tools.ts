import type { ToolSpec } from './types/manifest.js';

/** JSON schema of an id argument naming one record of the organization. */
function idProperty(description: string): Record<string, unknown> {
  return { type: 'string', minLength: 1, maxLength: 255, description };
}

/**
 * Tools through which an agent uses the platform's own capabilities for its
 * organization: it reads its agents, their recent runs and their evaluation
 * results, and proposes evaluation cases. Every call is scoped to the
 * organization of the run that makes it, and goes through the same tool
 * policy as any other tool. The only write, `platform.datasets.propose_case`,
 * never changes a dataset: it files a proposal a person or the autonomy
 * governor accepts.
 */
export const PLATFORM_TOOL_SPECS: Record<string, ToolSpec> = {
  'platform.agents.list': {
    name: 'platform.agents.list',
    description:
      "List the organization's agents (capabilities) with the release active, or in canary, in each environment: " +
      'ids, names, versions and canary share. Use the ids with the other platform tools.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Most agents to return; default 20.' } },
      additionalProperties: false,
    },
    config: {},
  },
  'platform.runs.recent': {
    name: 'platform.runs.recent',
    description:
      'Recent runs of one agent, newest first: status, error, cost, latency, tokens, model and short previews of input and output.',
    inputSchema: {
      type: 'object',
      properties: {
        capabilityId: idProperty('Agent (capability) id from platform.agents.list.'),
        limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Most runs to return; default 10.' },
      },
      required: ['capabilityId'],
      additionalProperties: false,
    },
    config: {},
  },
  'platform.evals.results': {
    name: 'platform.evals.results',
    description:
      'Latest evaluation runs of one release, or of every recent release of one agent: score, pass and fail counts, and the failing cases. ' +
      'Give exactly one of releaseId or capabilityId. Cases of a sealed dataset are listed by id only.',
    inputSchema: {
      type: 'object',
      properties: {
        releaseId: idProperty('Release id.'),
        capabilityId: idProperty('Agent (capability) id.'),
        limit: { type: 'integer', minimum: 1, maximum: 5, description: 'Most evaluation runs to return; default 3.' },
      },
      additionalProperties: false,
    },
    config: {},
  },
  'platform.datasets.propose_case': {
    name: 'platform.datasets.propose_case',
    description:
      "Propose a new evaluation case for one of the organization's datasets. The case is not added: it waits for a person " +
      'or the autonomy governor to accept it. Sealed datasets take no proposals.',
    inputSchema: {
      type: 'object',
      properties: {
        datasetId: idProperty('Dataset id.'),
        inputs: { type: 'object', description: 'The case inputs, as the agent receives them.' },
        expected: { type: 'string', minLength: 1, maxLength: 20_000, description: 'What a correct answer contains or does.' },
        description: { type: 'string', maxLength: 500, description: 'One line naming what the case tests.' },
        rationale: { type: 'string', minLength: 1, maxLength: 2_000, description: 'Why the case belongs in the dataset, e.g. the failing run it came from.' },
      },
      required: ['datasetId', 'inputs', 'expected', 'rationale'],
      additionalProperties: false,
    },
    config: {},
  },
};

/** Names of tools included in the credential-free built-in catalog. */
export type BuiltinToolName = keyof typeof BUILTIN_TOOL_SPECS;

/**
 * Credential-free tools shipped with the platform. The knowledge tools read
 * only the calling organization's knowledge base, and the platform tools
 * ({@link PLATFORM_TOOL_SPECS}) only the calling organization's agents.
 *
 * This is the shared catalog used by the server registry and the manifest
 * editor. Runtime input validation remains in the server adapters.
 */
export const BUILTIN_TOOL_SPECS: Record<string, ToolSpec> = {
  'json.parse': {
    name: 'json.parse',
    description: 'Parse a JSON string into a structured value.',
    inputSchema: {
      type: 'object',
      properties: { value: { type: 'string', maxLength: 1_000_000 } },
      required: ['value'],
      additionalProperties: false,
    },
    config: {},
  },
  'text.length': {
    name: 'text.length',
    description: 'Count Unicode code points and UTF-8 bytes in a string.',
    inputSchema: {
      type: 'object',
      properties: { value: { type: 'string', maxLength: 1_000_000 } },
      required: ['value'],
      additionalProperties: false,
    },
    config: {},
  },
  'knowledge.search': {
    name: 'knowledge.search',
    description:
      "Search the organization's reviewed knowledge base (policies, products, terms). Returns concept IDs with title, " +
      'trust tier (human-reviewed, machine-confirmed, unverified) and whether the concept is stale. Read a concept before relying on it.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 500, description: 'Words or a term to look up.' },
        limit: { type: 'integer', minimum: 1, maximum: 10, description: 'Most results to return; default 5.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    config: {},
  },
  'knowledge.read': {
    name: 'knowledge.read',
    description:
      'Read one knowledge concept by ID: its text, typed relations to other concepts (is_a, part_of, governs, related_to, supersedes), ' +
      'sources, trust tier and freshness. A deprecated concept names its replacement.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', minLength: 1, maxLength: 200, description: 'Concept ID, e.g. policies/refunds.' } },
      required: ['id'],
      additionalProperties: false,
    },
    config: {},
  },
  'knowledge.browse': {
    name: 'knowledge.browse',
    description: 'List one level of the knowledge tree: subdirectories and the concepts directly under a path. Omit path for the root.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', maxLength: 200, description: 'Directory such as policies; empty for the root.' } },
      additionalProperties: false,
    },
    config: {},
  },
  ...PLATFORM_TOOL_SPECS,
};
