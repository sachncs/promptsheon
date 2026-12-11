import { z } from 'zod';
import { BUILTIN_TOOL_SPECS } from '@promptsheon/shared';
import { NO_REACH, type ToolAdapter } from '../application/execution-ports.js';
import type { ConceptSummary, KnowledgeService, ResolvedRelation } from '../application/knowledge-service.js';

/**
 * Longest concept body handed to a model in one read, in characters. A
 * longer body is cut and flagged so the model knows it saw a prefix.
 */
export const KNOWLEDGE_READ_BODY_CHARS = 8_000;
/** Default and largest number of search results returned to a model. */
const DEFAULT_SEARCH_LIMIT = 5;
const MAX_SEARCH_LIMIT = 10;

const SearchInput = z.object({
  query: z.string().trim().min(1).max(500),
  limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional(),
}).strict();
const ReadInput = z.object({ id: z.string().trim().min(1).max(200) }).strict();
const BrowseInput = z.object({ path: z.string().trim().max(200).optional() }).strict();

/** A catalog spec by name; the catalog and these adapters ship together, so absence is a build defect. */
/** The catalog entry for a knowledge tool. They read only the organization's own knowledge base, so they need no reach. */
function catalogSpec(name: string) {
  const spec = BUILTIN_TOOL_SPECS[name];
  if (!spec) throw new Error(`tool catalog has no spec for ${name}`);
  return { ...spec, reach: NO_REACH };
}

function parse<T>(schema: z.ZodType<T>, input: Record<string, unknown>, tool: string): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new Error(`${tool} input is invalid: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`);
  return parsed.data;
}

function relation(entry: ResolvedRelation): { type: string; id: string; title: string | null } {
  return { type: entry.type, id: entry.conceptId, title: entry.title };
}

function brief(summary: ConceptSummary): Record<string, unknown> {
  return {
    id: summary.id,
    title: summary.title,
    type: summary.type,
    description: summary.description,
    trustTier: summary.trustTier,
    stale: summary.stale,
  };
}

/**
 * Tools through which an agent pulls organization knowledge when it needs
 * it, instead of having it pasted into every prompt. Each call is scoped to
 * the invoking organization; drafts awaiting review are never returned.
 * Reads carry the concept's revision and content hash, and the executor
 * journals every tool result, so a run's context is traceable to exact
 * concept content.
 */
export function createKnowledgeToolAdapters(knowledge: KnowledgeService): readonly ToolAdapter[] {
  return [
    {
      ...catalogSpec('knowledge.search'),
      invoke: async (input, context) => {
        const { query, limit } = parse(SearchInput, input, 'knowledge.search');
        const hits = knowledge.search(context.organizationId, query, { limit: limit ?? DEFAULT_SEARCH_LIMIT });
        return {
          results: hits.map((hit) => ({ ...brief(hit), score: hit.score })),
          ...(hits.length === 0 ? { note: 'No reviewed concept matches. Try other words or knowledge.browse.' } : {}),
        };
      },
    },
    {
      ...catalogSpec('knowledge.read'),
      invoke: async (input, context) => {
        const { id } = parse(ReadInput, input, 'knowledge.read');
        const view = knowledge.read(context.organizationId, id.replace(/^\/+|\.md$/g, ''));
        if (!view || view.status === 'draft') return { found: false, id, note: 'No such concept. Use knowledge.search to find concept IDs.' };
        const truncated = view.body.length > KNOWLEDGE_READ_BODY_CHARS;
        const supersededBy = view.incoming.find((entry) => entry.type === 'supersedes');
        return {
          found: true,
          ...brief(view),
          status: view.status,
          ...(view.staleAfter ? { staleAfter: view.staleAfter } : {}),
          ...(supersededBy ? { supersededBy: supersededBy.conceptId } : {}),
          aliases: view.aliases,
          body: truncated ? view.body.slice(0, KNOWLEDGE_READ_BODY_CHARS) : view.body,
          ...(truncated ? { bodyTruncated: true } : {}),
          relations: view.outgoing.map(relation),
          referencedBy: view.incoming.map(relation),
          broader: view.broader.map(relation),
          linked: view.linked.map(relation),
          sources: view.sources.map((source) => ({ resource: source.resource, ...(source.title ? { title: source.title } : {}) })),
          revision: view.revision,
          contentHash: view.contentHash,
        };
      },
    },
    {
      ...catalogSpec('knowledge.browse'),
      invoke: async (input, context) => {
        const { path } = parse(BrowseInput, input, 'knowledge.browse');
        const directory = knowledge.browse(context.organizationId, path ?? '');
        return {
          path: directory.path,
          directories: directory.directories,
          concepts: directory.concepts.map(brief),
        };
      },
    },
  ];
}
