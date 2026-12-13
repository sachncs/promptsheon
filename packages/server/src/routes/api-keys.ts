import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { createHash, randomBytes } from 'node:crypto';
import type { ApiKey } from '@promptsheon/shared';
import type { ApiKeyRepo } from '../repos/api-key.js';
import { parseBody, parseParams } from './validate.js';
import { AuditChain } from '../audit/chain.js';
import { requireAdmin, getOrgContext } from '../middleware/admin.js';
import { requireOrganizationId } from '../middleware/org-context.js';

const CreateApiKeySchema = z.object({
  name: z.string().min(1).max(255),
  /** Optional, and when sent must be the caller: a key always belongs to the member who mints it. */
  userId: z.string().min(1).max(255).optional(),
  role: z.enum(['admin', 'editor', 'reader', 'system']).default('reader'),
});
const ApiKeyParamsSchema = z.object({ id: z.string().trim().min(1).max(255) });

function actorOf(request: FastifyRequest): string {
  return request.userId ?? 'system';
}

/** A key as the API serves it: the stored hash never leaves the server, even to an admin. */
function toApiKeyView({ keyHash: _keyHash, ...view }: ApiKey): Omit<ApiKey, 'keyHash'> {
  return view;
}

/**
 * Register /api/api-keys routes. Keys are issued in plaintext exactly
 * once at creation; only the SHA-256 hash is stored, and it is never
 * served. Subsequent reads return the prefix + role + metadata. A key is
 * minted only for the caller: an admin who could mint one for another
 * member could act as them, for instance casting both of two
 * "independent" maker-checker approvals.
 */
export function registerApiKeyRoutes(
  app: FastifyInstance,
  deps: { apiKeyRepo: ApiKeyRepo; auditChain: AuditChain },
) {
  app.get('/api/api-keys', { preHandler: requireAdmin() }, async (_request, reply) => {
    const request = _request;
    // Never list across organizations: a caller without one gets 401, not every tenant's keys.
    const orgId = requireOrganizationId(request, reply);
    if (!orgId) return;
    return reply.send({ keys: deps.apiKeyRepo.listForOrg(orgId).map(toApiKeyView) });
  });

  app.post('/api/api-keys', { preHandler: requireAdmin() }, async (request, reply) => {
    const parsed = parseBody(reply, CreateApiKeySchema, request.body);
    if (!parsed.ok) return;
    const { name, role } = parsed.data;
    const ctx = getOrgContext(request);
    const userId = ctx.userId;
    if (parsed.data.userId !== undefined && parsed.data.userId !== userId) {
      return reply.code(403).send({ error: { code: 'FORBIDDEN', message: 'An API key can only be issued to the caller; the member must mint their own' } });
    }
    const targetRole = ctx.role === 'admin' ? role : (role === 'admin' ? 'reader' : role);
    const raw = `pk_${randomBytes(24).toString('hex')}`;
    const keyHash = createHash('sha256').update(raw).digest('hex');
    const keyPrefix = raw.slice(0, 12);
    // The key and its audit entry commit together: a refused write leaves no unaudited key behind.
    const created = deps.auditChain.recordChange(
      () => deps.apiKeyRepo.create({ name, userId, organizationId: ctx.orgId, keyHash, keyPrefix, role: targetRole }),
      (key) => ({
        userId: actorOf(request),
        action: 'api-key.create',
        resource: 'api_key',
        details: JSON.stringify({ keyId: key.id, name, userId, role: targetRole, escalated: role !== targetRole }),
        resourceKind: 'api_key',
        resourceId: key.id,
        organizationId: ctx.orgId,
      }),
    );
    return reply.code(201).send({ ...toApiKeyView(created), key: raw });
  });

  app.delete('/api/api-keys/:id', { preHandler: requireAdmin() }, async (request, reply) => {
    const parsedParams = parseParams(reply, ApiKeyParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const orgId = requireOrganizationId(request, reply);
    if (!orgId) return;
    // The revoke and its audit entry commit together, so a DELETE refused on a
    // locked database revoked nothing and its retry revokes the key afresh.
    const ok = deps.auditChain.recordChange(
      () => deps.apiKeyRepo.revokeInOrg(id, orgId),
      (revoked) => revoked
        ? { userId: actorOf(request), action: 'api-key.revoke', resource: 'api_key', details: JSON.stringify({ keyId: id }), resourceKind: 'api_key', resourceId: id, organizationId: orgId }
        : null,
    );
    if (!ok) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'API key not found' } });
    }
    return reply.code(204).send();
  });
}
