import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AuditIngestError, type AuditChain, type AuditIngestErrorCode } from '../audit/chain.js';
import type { AuditReplicationService } from '../application/audit-replication-service.js';
import { parseQuery } from './validate.js';

const ListQuerySchema = z.object({
  resource: z.string().max(120).optional(),
  action: z.string().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional().default(100),
  offset: z.coerce.number().int().min(0).optional().default(0),
});

const AuditReplicationFrameSchema = z.object({
  rowid: z.number().int().nonnegative(),
  previousHash: z.string(),
  entry: z.object({
    id: z.string().min(1),
    userId: z.string().min(1),
    action: z.string().min(1),
    resource: z.string().min(1),
    details: z.string(),
    timestamp: z.string().datetime(),
    entryHash: z.string().min(1),
    resourceKind: z.string().min(1),
    resourceId: z.string().min(1),
  }),
});

/** HTTP status for each reason a replicated frame is refused. */
const INGEST_ERROR_STATUS: Record<AuditIngestErrorCode, number> = {
  CHAIN_MISMATCH: 409,
  CONFLICT: 409,
  HASH_MISMATCH: 422,
  UNKNOWN_USER: 422,
};

function organizationOf(request: FastifyRequest): string | undefined {
  return request.orgContext?.orgId ?? request.agentOrgId;
}

/**
 * Registers the audit HTTP routes on the Fastify app. Serves `GET /api/audit`, `GET
 * /api/audit/verify`, `GET /api/audit/state`, `POST /api/audit/ingest` and 1 more.
 */
export function registerAuditRoutes(
  app: FastifyInstance,
  deps: { auditChain: AuditChain; replication: AuditReplicationService },
) {
  app.get('/api/audit', async (request, reply) => {
    const organizationId = organizationOf(request);
    if (!organizationId) {
      return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    }
    const parsed = parseQuery(reply, ListQuerySchema, request.query);
    if (!parsed.ok) return;
    const { limit, offset, resource, action } = parsed.data;

    const rows = deps.auditChain
      .entriesForOrganization(organizationId)
      .filter((entry) => !resource || entry.resource === resource)
      .filter((entry) => !action || entry.action === action)
      .reverse()
      .slice(offset, offset + limit);

    return reply.send({ entries: rows, limit, offset });
  });

  app.get('/api/audit/verify', async (_request, reply) => {
    const result = deps.auditChain.verify();
    return reply.send(result);
  });

  app.get('/api/audit/state', async (_request, reply) => {
    return reply.send(deps.auditChain.getChainState());
  });

  /**
   * Ingest an audit frame from the replicator daemon. Idempotent on
   * `id` so retries from the primary never duplicate rows. A frame
   * that does not extend this chain's head answers 409 (the daemon
   * resumes from `/api/audit/replication-state`); one whose hash
   * does not match its content, or whose author is unknown here,
   * answers 422.
   *
   * Wired only on hosts running as a replica; the primary does
   * not need this route.
   */
  app.post('/api/audit/ingest', async (request, reply) => {
    const parsed = AuditReplicationFrameSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'INVALID_FRAME', message: 'malformed audit frame' },
      });
    }
    try {
      return reply.send({ ok: true, ...deps.replication.ingest(parsed.data) });
    } catch (err) {
      if (!(err instanceof AuditIngestError)) throw err;
      return reply.code(INGEST_ERROR_STATUS[err.code]).send({ error: { code: err.code, message: err.message } });
    }
  });

  /**
   * Returns the highest rowid the replica has stored so the
   * primary's replicator daemon knows where to resume from.
   */
  app.get('/api/audit/replication-state', async (_request, reply) => {
    const state = deps.auditChain.getChainState();
    return reply.send({ lastRowid: state.lastRowid, lastHash: state.lastHash });
  });
}
