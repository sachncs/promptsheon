import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { decodeEvidenceCursor, encodeEvidenceCursor, EVIDENCE_EVENT_TYPES, EVIDENCE_PAGE_MAX, type EvidenceListOptions, type EvidenceRepo } from '../repos/evidence.js';
import { parseParams, parseQuery } from './validate.js';
import { organizationIdOf } from '../middleware/org-context.js';
import { sendSignedJson, type ExportSigner } from '../audit/export-signer.js';

const EvidenceQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(EVIDENCE_PAGE_MAX).default(100),
  before: z.string().datetime({ offset: true }).optional(),
  /** Opaque position from a previous page's `nextCursor`. */
  cursor: z.string().min(1).max(1024).transform((value, context) => {
    const decoded = decodeEvidenceCursor(value);
    if (!decoded) {
      context.addIssue({ code: 'custom', message: 'cursor is not a cursor this server returned' });
      return z.NEVER;
    }
    return decoded;
  }).optional(),
  eventType: z.enum(EVIDENCE_EVENT_TYPES).optional(),
  agentHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  workspaceId: z.string().min(1).max(255).optional(),
  traceId: z.string().min(1).max(255).optional(),
}).refine(
  // A trace's evidence is one unfiltered page: refuse what it would ignore rather than sign it as applied.
  (query) => query.traceId === undefined || (query.cursor === undefined && query.before === undefined && query.eventType === undefined && query.agentHash === undefined),
  { message: 'traceId cannot be combined with cursor, before, eventType or agentHash', path: ['traceId'] },
);
type EvidenceQuery = z.infer<typeof EvidenceQuerySchema>;

function listOptionsOf(query: EvidenceQuery): EvidenceListOptions {
  return {
    limit: query.limit,
    ...(query.before ? { before: query.before } : {}),
    ...(query.cursor ? { cursor: query.cursor } : {}),
    ...(query.eventType ? { eventType: query.eventType } : {}),
    ...(query.agentHash ? { agentHash: query.agentHash } : {}),
    ...(query.workspaceId ? { workspaceId: query.workspaceId } : {}),
  };
}

/** The selection an export page was made by, as signed inside it; paging (`limit`, `cursor`) aside. */
function filtersOf(query: EvidenceQuery): Record<string, string> {
  return {
    ...(query.traceId ? { traceId: query.traceId } : {}),
    ...(query.workspaceId ? { workspaceId: query.workspaceId } : {}),
    ...(query.before ? { before: query.before } : {}),
    ...(query.eventType ? { eventType: query.eventType } : {}),
    ...(query.agentHash ? { agentHash: query.agentHash } : {}),
  };
}

const TraceParamsSchema = z.strictObject({ id: z.string().min(1).max(255) });
const TraceEvidenceQuerySchema = z.strictObject({ workspaceId: z.string().min(1).max(255).optional() });

/**
 * Tenant-scoped evidence timeline and export adapter. With an export signer the
 * export carries a detached Ed25519 signature; `GET /api/evidence/signing-key`
 * serves the current public key and `GET /api/evidence/signing-keys` every key,
 * retired ones included, with its key id.
 */
export function registerEvidenceRoutes(
  app: FastifyInstance,
  deps: {
    repo: EvidenceRepo;
    requireAdmin: () => (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    exportSigner?: ExportSigner | undefined;
  },
): void {
  app.get('/api/evidence', { preHandler: deps.requireAdmin() }, async (request, reply) => {
    const organizationId = organizationIdOf(request);
    if (!organizationId) return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    const parsed = parseQuery(reply, EvidenceQuerySchema, request.query);
    if (!parsed.ok) return;
    const { traceId, workspaceId } = parsed.data;
    if (traceId) {
      const items = deps.repo.listByTrace(organizationId, traceId, workspaceId);
      return reply.send({ items, total: items.length, nextCursor: null });
    }
    const page = deps.repo.pageByOrganization(organizationId, listOptionsOf(parsed.data));
    return reply.send({ items: page.items, total: page.items.length, nextCursor: page.nextCursor });
  });

  app.get('/api/evidence/export', { preHandler: deps.requireAdmin() }, async (request, reply) => {
    const organizationId = organizationIdOf(request);
    if (!organizationId) return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    const parsed = parseQuery(reply, EvidenceQuerySchema, request.query);
    if (!parsed.ok) return;
    // A trace's evidence is one page; an organization's is paged by cursor.
    const page = parsed.data.traceId
      ? { items: deps.repo.listByTrace(organizationId, parsed.data.traceId, parsed.data.workspaceId), nextCursor: null }
      : deps.repo.pageByOrganization(organizationId, listOptionsOf(parsed.data));
    reply.header('Content-Disposition', 'attachment; filename="promptsheon-evidence.json"');
    // Each page is signed on its own. Naming the requested cursor and the next one
    // inside the signed body chains the pages, so a dropped or reordered page is detectable.
    return sendSignedJson(reply, deps.exportSigner, {
      schemaVersion: '1.0',
      organizationId,
      exportedAt: new Date().toISOString(),
      // The filters applied, so a signed page says what it was selected by.
      filters: filtersOf(parsed.data),
      cursor: parsed.data.cursor ? encodeEvidenceCursor(parsed.data.cursor) : null,
      nextCursor: page.nextCursor,
      items: page.items,
    });
  });

  // The public key is not a secret; any signed-in caller may fetch it to verify an export.
  app.get('/api/evidence/signing-key', async (_request, reply) => {
    if (!deps.exportSigner) {
      return reply.code(404).send({ error: { code: 'EXPORT_SIGNING_DISABLED', message: 'this deployment does not sign compliance exports' } });
    }
    return reply.send(deps.exportSigner.verificationKey);
  });

  // Every key an export of this deployment may have been signed with: the current one and the retired ones.
  app.get('/api/evidence/signing-keys', async (_request, reply) => {
    if (!deps.exportSigner) {
      return reply.code(404).send({ error: { code: 'EXPORT_SIGNING_DISABLED', message: 'this deployment does not sign compliance exports' } });
    }
    const { verificationKey, retiredVerificationKeys } = deps.exportSigner;
    return reply.send({
      currentKeyId: verificationKey.keyId,
      keys: [
        { ...verificationKey, status: 'current' },
        ...retiredVerificationKeys.map((key) => ({ ...key, status: 'retired' })),
      ],
    });
  });

  app.get('/api/traces/:id/evidence', { preHandler: deps.requireAdmin() }, async (request, reply) => {
    const parsed = parseParams(reply, TraceParamsSchema, request.params);
    if (!parsed.ok) return;
    const organizationId = organizationIdOf(request);
    if (!organizationId) return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    const query = parseQuery(reply, TraceEvidenceQuerySchema, request.query);
    if (!query.ok) return;
    const items = deps.repo.listByTrace(organizationId, parsed.data.id, query.data.workspaceId);
    return reply.send({ traceId: parsed.data.id, items, total: items.length });
  });
}
