import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { EVIDENCE_EVENT_TYPES, type EvidenceRepo } from '../repos/evidence.js';
import { parseParams, parseQuery } from './validate.js';
import { organizationIdOf } from '../middleware/org-context.js';
import { sendSignedJson, type ExportSigner } from '../audit/export-signer.js';

const EvidenceQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  before: z.string().datetime({ offset: true }).optional(),
  eventType: z.enum(EVIDENCE_EVENT_TYPES).optional(),
  agentHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  workspaceId: z.string().min(1).max(255).optional(),
  traceId: z.string().min(1).max(255).optional(),
});
const TraceParamsSchema = z.strictObject({ id: z.string().min(1).max(255) });
const TraceEvidenceQuerySchema = z.strictObject({ workspaceId: z.string().min(1).max(255).optional() });

/**
 * Tenant-scoped evidence timeline and export adapter. With an export signer the
 * export carries a detached Ed25519 signature, and `GET /api/evidence/signing-key`
 * serves the public key that verifies it.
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
    const { limit, before, eventType, traceId, agentHash, workspaceId } = parsed.data;
    if (traceId) {
      const items = deps.repo.listByTrace(organizationId, traceId, workspaceId);
      return reply.send({ items, total: items.length });
    }
    const items = deps.repo.listByOrganization(organizationId, {
      limit,
      ...(before ? { before } : {}),
      ...(eventType ? { eventType } : {}),
      ...(agentHash ? { agentHash } : {}),
      ...(workspaceId ? { workspaceId } : {}),
    });
    return reply.send({ items, total: items.length });
  });

  app.get('/api/evidence/export', { preHandler: deps.requireAdmin() }, async (request, reply) => {
    const organizationId = organizationIdOf(request);
    if (!organizationId) return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    const parsed = parseQuery(reply, EvidenceQuerySchema, request.query);
    if (!parsed.ok) return;
    const items = parsed.data.traceId
      ? deps.repo.listByTrace(organizationId, parsed.data.traceId, parsed.data.workspaceId)
      : deps.repo.listByOrganization(organizationId, { limit: parsed.data.limit, ...(parsed.data.before ? { before: parsed.data.before } : {}), ...(parsed.data.eventType ? { eventType: parsed.data.eventType } : {}), ...(parsed.data.agentHash ? { agentHash: parsed.data.agentHash } : {}), ...(parsed.data.workspaceId ? { workspaceId: parsed.data.workspaceId } : {}) });
    reply.header('Content-Disposition', 'attachment; filename="promptsheon-evidence.json"');
    return sendSignedJson(reply, deps.exportSigner, { schemaVersion: '1.0', organizationId, exportedAt: new Date().toISOString(), items });
  });

  // The public key is not a secret; any signed-in caller may fetch it to verify an export.
  app.get('/api/evidence/signing-key', async (_request, reply) => {
    if (!deps.exportSigner) {
      return reply.code(404).send({ error: { code: 'EXPORT_SIGNING_DISABLED', message: 'this deployment does not sign compliance exports' } });
    }
    return reply.send(deps.exportSigner.verificationKey);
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
