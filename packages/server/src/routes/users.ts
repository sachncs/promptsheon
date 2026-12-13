import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { UserRepo } from '../repos/user.js';
import { parseBody, parseParams } from './validate.js';
import { AuditChain } from '../audit/chain.js';
import { requireAdmin } from '../middleware/admin.js';
import type { MembershipRepo } from '../repos/org.js';
import { requireOrganizationId } from '../middleware/org-context.js';
import { LAST_ADMIN_ERROR } from './last-admin.js';

const CreateUserSchema = z.object({
  email: z.string().email().max(255),
  name: z.string().min(1).max(255),
  role: z.enum(['admin', 'editor', 'reader', 'system']).optional(),
});

const UpdateRoleSchema = z.object({
  role: z.enum(['admin', 'editor', 'reader', 'system']),
});

const UserParamsSchema = z.object({
  id: z.string().trim().min(1).max(255),
});

function actorOf(request: FastifyRequest): string {
  return request.userId ?? 'system';
}

/**
 * Registers the user HTTP routes on the Fastify app. Serves `GET /api/users`, `GET /api/users/me`,
 * `GET /api/users/:id`, `POST /api/users` and 1 more.
 */
export function registerUserRoutes(
  app: FastifyInstance,
  deps: { userRepo: UserRepo; auditChain: AuditChain; membershipRepo?: MembershipRepo },
) {
  app.get('/api/users', { preHandler: requireAdmin() }, async (request, reply) => {
    const orgId = requireOrganizationId(request, reply);
    if (!orgId) return;
    const users = deps.userRepo.listForOrg(orgId);
    return reply.send({ users });
  });

  app.get('/api/users/me', async (request, reply) => {
    const orgId = requireOrganizationId(request, reply);
    if (!orgId) return;
    const userId = actorOf(request);
    const user = deps.userRepo.findByIdInOrg(userId, orgId);
    if (!user) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Current user not found' } });
    }
    return reply.send(user);
  });

  app.get('/api/users/:id', async (request, reply) => {
    const orgId = requireOrganizationId(request, reply);
    if (!orgId) return;
    const parsedParams = parseParams(reply, UserParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const user = deps.userRepo.findByIdInOrg(id, orgId);
    if (!user) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'User not found' } });
    }
    return reply.send(user);
  });

  app.post('/api/users', { preHandler: requireAdmin() }, async (request, reply) => {
    const orgId = requireOrganizationId(request, reply);
    if (!orgId) return;
    const parsed = parseBody(reply, CreateUserSchema, request.body);
    if (!parsed.ok) return;
    // The user, the membership and the audit entry commit together, so a refused POST leaves no
    // unaudited user. An address is unique per organization: one used by another tenant creates
    // this organization's own user, so the answer never tells whether it exists elsewhere.
    const user = deps.auditChain.recordChange(
      () => {
        const created = deps.userRepo.createInOrgIfAddressFree(parsed.data, orgId);
        if (created && deps.membershipRepo) {
          const role = parsed.data.role === 'admin'
            ? 'admin'
            : parsed.data.role === 'editor'
              ? 'editor'
              : 'viewer';
          deps.membershipRepo.addOrgMember(orgId, created.id, role);
        }
        return created;
      },
      (created) => created
        ? { userId: actorOf(request), action: 'user.create', resource: 'user', details: JSON.stringify({ userId: created.id, email: created.email, role: created.role }), resourceKind: 'user', resourceId: created.id, organizationId: orgId }
        : null,
    );
    if (!user) {
      return reply.code(409).send({ error: { code: 'USER_EXISTS', message: 'A user with this email already belongs to the organization' } });
    }
    return reply.code(201).send(user);
  });

  app.put('/api/users/:id/role', { preHandler: requireAdmin() }, async (request, reply) => {
    const orgId = requireOrganizationId(request, reply);
    const parsedParams = parseParams(reply, UserParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, UpdateRoleSchema, request.body);
    if (!parsed.ok) return;
    if (!orgId) return;
    const existing = deps.userRepo.findByIdInOrg(id, orgId);
    if (!existing) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'User not found' } });
    }
    // The global role belongs to the user's home organization. A member who joined from another
    // organization keeps it; this organization sets their role here through its membership.
    if (deps.userRepo.homeOrganizationOf(id) !== orgId) {
      return reply.code(403).send({
        error: {
          code: 'FOREIGN_USER',
          message: 'User belongs to another organization; set their role here with POST /api/orgs/:id/members',
        },
      });
    }
    const user = deps.auditChain.recordChange(
      () => deps.userRepo.updateRoleInOrg(id, orgId, parsed.data.role),
      (updated) => updated && updated !== 'last-admin'
        ? { userId: actorOf(request), action: 'user.update_role', resource: 'user', details: JSON.stringify({ userId: id, newRole: parsed.data.role }), resourceKind: 'user', resourceId: id, organizationId: orgId }
        : null,
    );
    if (user === 'last-admin') {
      return reply.code(409).send({ error: LAST_ADMIN_ERROR });
    }
    if (!user) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'User not found' } });
    }
    return reply.send(user);
  });
}
