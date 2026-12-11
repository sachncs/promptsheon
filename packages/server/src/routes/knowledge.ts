import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ConceptIdSchema, KnowledgeConceptInputSchema } from '@promptsheon/shared';
import {
  KnowledgeBundleError,
  KnowledgeNotFoundError,
  KnowledgeOntologyError,
  KnowledgePoisoningError,
  MAX_SEARCH_RESULTS,
  type KnowledgeService,
} from '../application/knowledge-service.js';
import { CurationFailedError, MAX_CURATION_DOCUMENT_CHARS, type KnowledgeCuratorAgent } from '../agents/knowledge/curator.js';
import { KnowledgeRevisionConflictError, MAX_CONCEPTS_PER_ORG } from '../repos/knowledge.js';
import { registerRouteDoc } from '../openapi.js';
import { parseBody, parseQuery } from './validate.js';
import { organizationIdOf } from '../middleware/org-context.js';

/** Largest request body accepted for a bundle import. */
const BUNDLE_BODY_LIMIT_BYTES = 16 * 1024 * 1024;
const LOG_LIMIT_DEFAULT = 100;

const RevisionSchema = z.number().int().min(0);
const ConceptQuerySchema = z.object({ id: ConceptIdSchema });
const SaveConceptSchema = z.object({ concept: KnowledgeConceptInputSchema, expectedRevision: RevisionSchema.optional() }).strict();
const VerifySchema = z.object({ id: ConceptIdSchema, expectedRevision: RevisionSchema }).strict();
const DeprecateSchema = z.object({ id: ConceptIdSchema, expectedRevision: RevisionSchema, supersededBy: ConceptIdSchema.optional() }).strict();
const SearchQuerySchema = z.object({
  q: z.string().trim().min(1).max(500),
  limit: z.coerce.number().int().min(1).max(MAX_SEARCH_RESULTS).optional(),
  includeDrafts: z.enum(['true', 'false']).optional(),
});
const BrowseQuerySchema = z.object({ path: z.string().trim().max(200).optional() });
const LogQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(500).optional() });
const CurateSchema = z.object({
  title: z.string().trim().min(1).max(300),
  text: z.string().min(1).max(MAX_CURATION_DOCUMENT_CHARS),
  resource: z.string().trim().min(1).max(2_000).optional(),
}).strict();
const BundleSchema = z.object({
  files: z.array(z.object({ path: z.string().trim().min(1).max(260), content: z.string().max(200_000) }).strict()).min(1).max(MAX_CONCEPTS_PER_ORG * 2),
}).strict();

/** Dependencies of the knowledge routes. */
export interface KnowledgeDeps {
  knowledge: KnowledgeService;
  curator: KnowledgeCuratorAgent;
  adminOnly: (request: FastifyRequest) => boolean;
}

/** The OKF actor for the authenticated caller. */
function actorOf(request: FastifyRequest): string {
  return `human:${request.userId ?? request.orgContext?.userId ?? 'unknown'}`;
}

function requireOrg(request: FastifyRequest, reply: FastifyReply): string | null {
  const organizationId = organizationIdOf(request);
  if (!organizationId) {
    void reply.code(403).send({ error: { code: 'FORBIDDEN', message: 'an organization context is required' } });
    return null;
  }
  return organizationId;
}

function forbidden(reply: FastifyReply, message: string): FastifyReply {
  return reply.code(403).send({ error: { code: 'FORBIDDEN', message } });
}

/** Map knowledge domain errors to HTTP responses; anything else propagates. */
function sendKnowledgeError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof KnowledgeRevisionConflictError) {
    return reply.code(409).send({ error: { code: 'REVISION_CONFLICT', message: error.message, currentRevision: error.currentRevision } });
  }
  if (error instanceof KnowledgeOntologyError) {
    return reply.code(422).send({ error: { code: 'ONTOLOGY_INVALID', message: error.message, issues: error.issues } });
  }
  if (error instanceof KnowledgeBundleError) {
    return reply.code(422).send({ error: { code: 'BUNDLE_NOT_CONFORMANT', message: error.message, issues: error.issues } });
  }
  if (error instanceof KnowledgePoisoningError) {
    return reply.code(422).send({ error: { code: 'KNOWLEDGE_POISONED', message: error.message, poisoned: error.poisoned } });
  }
  if (error instanceof KnowledgeNotFoundError) {
    return reply.code(404).send({ error: { code: 'NOT_FOUND', message: error.message } });
  }
  if (error instanceof CurationFailedError) {
    return reply.code(422).send({ error: { code: 'CURATION_FAILED', message: error.message } });
  }
  throw error;
}

/**
 * Knowledge base routes. Reads are open to organization members. Anything
 * that makes content visible to agents (verifying, deprecating, importing,
 * or editing a concept that is not a draft) is admin-only; a member's new
 * concept is saved as a draft for an admin to review.
 */
export function registerKnowledgeRoutes(app: FastifyInstance, deps: KnowledgeDeps): void {
  const { knowledge } = deps;

  app.get('/api/knowledge/concepts', async (request, reply) => {
    const organizationId = requireOrg(request, reply);
    if (!organizationId) return;
    return reply.send({ items: knowledge.list(organizationId), ontologyIssues: knowledge.checkOntology(organizationId) });
  });
  registerRouteDoc({ method: 'get', path: '/api/knowledge/concepts', summary: 'List knowledge concepts with trust, freshness and ontology issues', tags: ['knowledge'] });

  app.get('/api/knowledge/concept', async (request, reply) => {
    const organizationId = requireOrg(request, reply);
    if (!organizationId) return;
    const parsed = parseQuery(reply, ConceptQuerySchema, request.query);
    if (!parsed.ok) return;
    const view = knowledge.read(organizationId, parsed.data.id);
    if (!view) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: `concept not found: ${parsed.data.id}` } });
    return reply.send(view);
  });
  registerRouteDoc({ method: 'get', path: '/api/knowledge/concept', summary: 'Read a concept with its relations in both directions', tags: ['knowledge'], query: ConceptQuerySchema });

  app.put('/api/knowledge/concept', async (request, reply) => {
    const organizationId = requireOrg(request, reply);
    if (!organizationId) return;
    const parsed = parseBody(reply, SaveConceptSchema, request.body);
    if (!parsed.ok) return;
    const { concept, expectedRevision } = parsed.data;
    const current = knowledge.read(organizationId, concept.id);
    const admin = deps.adminOnly(request);
    if (current && current.status !== 'draft' && !admin) {
      return forbidden(reply, 'only an organization admin can change a concept agents can read');
    }
    try {
      const saved = knowledge.author(organizationId, concept, actorOf(request), {
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        asDraft: !admin,
      });
      return reply.code(current ? 200 : 201).send(saved);
    } catch (error) {
      return sendKnowledgeError(reply, error);
    }
  });
  registerRouteDoc({ method: 'put', path: '/api/knowledge/concept', summary: 'Create or replace a concept; resets its verification', tags: ['knowledge'], body: SaveConceptSchema });

  app.post('/api/knowledge/concept/verify', async (request, reply) => {
    const organizationId = requireOrg(request, reply);
    if (!organizationId) return;
    if (!deps.adminOnly(request)) return forbidden(reply, 'only an organization admin can verify knowledge');
    const parsed = parseBody(reply, VerifySchema, request.body);
    if (!parsed.ok) return;
    try {
      return reply.send(knowledge.verify(organizationId, parsed.data.id, actorOf(request), parsed.data.expectedRevision));
    } catch (error) {
      return sendKnowledgeError(reply, error);
    }
  });
  registerRouteDoc({ method: 'post', path: '/api/knowledge/concept/verify', summary: 'Record a human review; a draft becomes stable', tags: ['knowledge'], body: VerifySchema });

  app.post('/api/knowledge/concept/deprecate', async (request, reply) => {
    const organizationId = requireOrg(request, reply);
    if (!organizationId) return;
    if (!deps.adminOnly(request)) return forbidden(reply, 'only an organization admin can deprecate knowledge');
    const parsed = parseBody(reply, DeprecateSchema, request.body);
    if (!parsed.ok) return;
    const { id, expectedRevision, supersededBy } = parsed.data;
    try {
      return reply.send(knowledge.deprecate(organizationId, id, actorOf(request), expectedRevision, supersededBy));
    } catch (error) {
      return sendKnowledgeError(reply, error);
    }
  });
  registerRouteDoc({ method: 'post', path: '/api/knowledge/concept/deprecate', summary: 'Deprecate a concept, optionally naming its replacement', tags: ['knowledge'], body: DeprecateSchema });

  app.get('/api/knowledge/search', async (request, reply) => {
    const organizationId = requireOrg(request, reply);
    if (!organizationId) return;
    const parsed = parseQuery(reply, SearchQuerySchema, request.query);
    if (!parsed.ok) return;
    const { q, limit, includeDrafts } = parsed.data;
    return reply.send({ results: knowledge.search(organizationId, q, { ...(limit ? { limit } : {}), includeDrafts: includeDrafts === 'true' }) });
  });
  registerRouteDoc({ method: 'get', path: '/api/knowledge/search', summary: 'Rank concepts by relevance, trust and freshness', tags: ['knowledge'], query: SearchQuerySchema });

  app.get('/api/knowledge/browse', async (request, reply) => {
    const organizationId = requireOrg(request, reply);
    if (!organizationId) return;
    const parsed = parseQuery(reply, BrowseQuerySchema, request.query);
    if (!parsed.ok) return;
    return reply.send(knowledge.browse(organizationId, parsed.data.path ?? '', { includeDrafts: true }));
  });
  registerRouteDoc({ method: 'get', path: '/api/knowledge/browse', summary: 'List one level of the concept tree', tags: ['knowledge'], query: BrowseQuerySchema });

  app.get('/api/knowledge/log', async (request, reply) => {
    const organizationId = requireOrg(request, reply);
    if (!organizationId) return;
    const parsed = parseQuery(reply, LogQuerySchema, request.query);
    if (!parsed.ok) return;
    return reply.send({ items: knowledge.log(organizationId, parsed.data.limit ?? LOG_LIMIT_DEFAULT) });
  });
  registerRouteDoc({ method: 'get', path: '/api/knowledge/log', summary: 'Newest knowledge changes', tags: ['knowledge'], query: LogQuerySchema });

  app.post('/api/knowledge/curate', async (request, reply) => {
    const organizationId = requireOrg(request, reply);
    if (!organizationId) return;
    const parsed = parseBody(reply, CurateSchema, request.body);
    if (!parsed.ok) return;
    const { title, text, resource } = parsed.data;
    try {
      const result = await deps.curator.curate(organizationId, { title, text, ...(resource ? { resource } : {}) });
      return reply.code(201).send(result);
    } catch (error) {
      return sendKnowledgeError(reply, error);
    }
  });
  registerRouteDoc({ method: 'post', path: '/api/knowledge/curate', summary: 'Have the curator agent propose draft concepts from a document', tags: ['knowledge'], body: CurateSchema });

  app.get('/api/knowledge/bundle', async (request, reply) => {
    const organizationId = requireOrg(request, reply);
    if (!organizationId) return;
    return reply.send({ files: knowledge.exportBundle(organizationId) });
  });
  registerRouteDoc({ method: 'get', path: '/api/knowledge/bundle', summary: 'Export knowledge as an Open Knowledge Format bundle', tags: ['knowledge'] });

  app.post('/api/knowledge/bundle', { bodyLimit: BUNDLE_BODY_LIMIT_BYTES }, async (request, reply) => {
    const organizationId = requireOrg(request, reply);
    if (!organizationId) return;
    if (!deps.adminOnly(request)) return forbidden(reply, 'only an organization admin can import knowledge');
    const parsed = parseBody(reply, BundleSchema, request.body);
    if (!parsed.ok) return;
    try {
      const { saved, issues } = knowledge.importBundle(organizationId, parsed.data.files, actorOf(request));
      return reply.code(201).send({ imported: saved.length, issues });
    } catch (error) {
      return sendKnowledgeError(reply, error);
    }
  });
  registerRouteDoc({ method: 'post', path: '/api/knowledge/bundle', summary: 'Import an Open Knowledge Format bundle atomically', tags: ['knowledge'], body: BundleSchema });
}
