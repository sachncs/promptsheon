import type { ToolSpec } from './types/manifest.js';

/**
 * Credential-free tools shipped with the platform. The knowledge tools read
 * only the calling organization's knowledge base.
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
};

/** Names of tools included in the credential-free built-in catalog. */
export type BuiltinToolName = keyof typeof BUILTIN_TOOL_SPECS;
