import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AuditIngestError, type AuditChain, type AuditIngestErrorCode } from '../audit/chain.js';
import type { AuditReplicationService } from '../application/audit-replication-service.js';
import type { AuditEntryLabeler } from '../application/audit-entry-labels.js';
import { constantTimeEqual, sha256Hex } from '../identity/apikey.js';
import { parseQuery } from './validate.js';
import { organizationIdOf } from '../middleware/org-context.js';
import { adminOnly } from '../middleware/admin.js';

const ListQuerySchema = z.object({
  resource: z.string().max(120).optional(),
  resourceId: z.string().max(255).optional(),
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
    organizationId: z.string().min(1).optional(),
  }),
});

/** HTTP status for each reason a replicated frame is refused. */
const INGEST_ERROR_STATUS: Record<AuditIngestErrorCode, number> = {
  CHAIN_MISMATCH: 409,
  CONFLICT: 409,
  HASH_MISMATCH: 422,
  UNKNOWN_USER: 422,
};

const BEARER_PREFIX = 'Bearer ';

/**
 * Builds a preHandler that admits only requests bearing the replica ingest token. Digests are
 * compared so the comparison is constant-time whatever the presented token's length.
 */
function requireReplicationToken(expectedToken: string) {
  const expectedDigest = sha256Hex(expectedToken);
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const header = request.headers.authorization;
    const presented = header?.startsWith(BEARER_PREFIX) ? header.slice(BEARER_PREFIX.length) : undefined;
    if (presented === undefined || !constantTimeEqual(sha256Hex(presented), expectedDigest)) {
      return reply.code(401).send({
        error: { code: 'UNAUTHORIZED', message: 'audit replication requires the replica ingest token' },
      });
    }
  };
}

/**
 * The `details` of an audit entry as `request` may see them. Entries record
 * what admin-only routes withhold (a vault secret's name and fingerprint, a
 * webhook's target), so only the organization's admins read them; any other
 * member sees each entry's action, resource, actor and time with empty
 * details.
 */
export function visibleAuditDetails(request: FastifyRequest, details: string): string {
  return adminOnly(request) ? details : '';
}

/**
 * Registers the audit HTTP routes on the Fastify app: `GET /api/audit`, `GET /api/audit/verify`
 * and `GET /api/audit/state`. Entry details are served to the organization's admins only
 * ({@link visibleAuditDetails}). When `replicaIngestToken` is given (the server runs as an audit
 * replica) it also serves `POST /api/audit/ingest` and `GET /api/audit/replication-state`, which
 * admit only `Authorization: Bearer <replicaIngestToken>`; organization API keys never reach
 * them. Without the token those two routes do not exist. When `labeler` is given, each listed
 * entry also carries `actorName`, `resourceLabel` and `capabilityId`, resolved within the
 * caller's organization (null where they cannot be).
 */
export function registerAuditRoutes(
  app: FastifyInstance,
  deps: { auditChain: AuditChain; replication: AuditReplicationService; replicaIngestToken?: string; labeler?: AuditEntryLabeler },
) {
  app.get('/api/audit', async (request, reply) => {
    const organizationId = organizationIdOf(request);
    if (!organizationId) {
      return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    }
    const parsed = parseQuery(reply, ListQuerySchema, request.query);
    if (!parsed.ok) return;
    const { limit, offset, resource, resourceId, action } = parsed.data;

    const rows = deps.auditChain
      .recentPageForOrganization(organizationId, {
        // An empty filter matched everything before paging moved into SQL, and still does.
        ...(resource ? { resource } : {}),
        ...(resourceId ? { resourceId } : {}),
        ...(action ? { action } : {}),
        limit,
        offset,
      })
      .map((entry) => ({ ...entry, details: visibleAuditDetails(request, entry.details) }));
    const labels = deps.labeler?.labelsFor(organizationId, rows);
    const entries = labels ? rows.map((entry, index) => ({ ...entry, ...labels[index] })) : rows;

    return reply.send({ entries, limit, offset });
  });

  // Public by design: anyone may check that the chain is intact. The check
  // runs once per chain state (verifyCurrentHead), so repeating the call
  // cannot make the server re-hash the whole log. Where the chain breaks is
  // named only to a member of the organization that broken entry belongs to;
  // everyone else, anonymous callers included, learns intact or broken.
  app.get('/api/audit/verify', async (request, reply) => {
    const result = deps.auditChain.verifyCurrentHead();
    if (result.brokenAt === undefined) return reply.send({ valid: result.valid });
    const organizationId = organizationIdOf(request);
    const entryOrganization = deps.auditChain.organizationOfEntry(result.brokenAt);
    const mayLocate = organizationId !== null && entryOrganization === organizationId;
    return reply.send(mayLocate ? { valid: result.valid, brokenAt: result.brokenAt } : { valid: result.valid });
  });

  app.get('/api/audit/state', async (_request, reply) => {
    return reply.send(deps.auditChain.getChainState());
  });

  if (deps.replicaIngestToken !== undefined) {
    registerReplicationRoutes(app, deps.auditChain, deps.replication, deps.replicaIngestToken);
  }
}

function registerReplicationRoutes(
  app: FastifyInstance,
  auditChain: AuditChain,
  replication: AuditReplicationService,
  replicaIngestToken: string,
): void {
  const preHandler = requireReplicationToken(replicaIngestToken);

  /**
   * Ingest an audit frame from the replicator daemon. Idempotent on
   * `id` so retries from the primary never duplicate rows. A frame
   * that does not extend this chain's head answers 409 (the daemon
   * resumes from `/api/audit/replication-state`); one whose hash
   * does not match its content, or whose author is unknown here,
   * answers 422.
   */
  app.post('/api/audit/ingest', { preHandler }, async (request, reply) => {
    const parsed = AuditReplicationFrameSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: { code: 'INVALID_FRAME', message: 'malformed audit frame' },
      });
    }
    try {
      return reply.send({ ok: true, ...replication.ingest(parsed.data) });
    } catch (err) {
      if (!(err instanceof AuditIngestError)) throw err;
      return reply.code(INGEST_ERROR_STATUS[err.code]).send({ error: { code: err.code, message: err.message } });
    }
  });

  /**
   * Returns the highest primary rowid the replica has stored so the
   * primary's replicator daemon knows where to resume from.
   */
  app.get('/api/audit/replication-state', { preHandler }, async (_request, reply) => {
    const state = auditChain.getChainState();
    return reply.send({ lastRowid: state.lastRowid, lastHash: state.lastHash });
  });
}
