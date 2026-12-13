import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { OrgRepo, TeamRepo, MembershipRepo } from '../repos/org.js';
import type { AuditChain, AuditEntryInput } from '../audit/chain.js';
import { parseBody, parseParams, parseQuery } from './validate.js';
import { NotFoundError } from '@promptsheon/shared';
import { cedarGate } from '../policy/gate.js';
import { assertOrgScope } from '../middleware/org-context.js';
import { LAST_ADMIN_ERROR } from './last-admin.js';

const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
  offset: z.coerce.number().int().min(0).optional().default(0),
});

const CreateOrgSchema = z.object({
  name: z.string().min(1).max(255),
  slug: z.string().min(1).max(64).regex(/^[a-z0-9-]+$/),
});

const UpdateOrgSchema = CreateOrgSchema.partial();

const CreateTeamSchema = z.object({
  name: z.string().min(1).max(255),
});

const AddOrgMemberSchema = z.object({
  userId: z.string().min(1),
  role: z.enum(['admin', 'approver', 'editor', 'viewer']),
});

const OrganizationParamsSchema = z.object({
  id: z.string().trim().min(1).max(255),
});

const OrganizationMemberParamsSchema = z.object({
  orgId: z.string().trim().min(1).max(255),
  userId: z.string().trim().min(1).max(255),
});

/**
 * Cedar gates. The caller is a User whose parent is the Role they hold
 * in their current organization. `Org::Manage` (organizations and their
 * members) admits admins only, so no other role can grant itself admin;
 * `Registry::Sign` (teams) admits admins and approvers. See
 * `policies/promptsheon.cedar`.
 */
const adminOnly = cedarGate({ action: 'Org::Manage', resource: 'default' });
const adminOrApprover = cedarGate({ action: 'Registry::Sign', resource: 'default' });

/** The audit entry recording a change to `userId`'s membership of `orgId`, filed under that organization. */
function memberEntry(actorId: string, action: string, orgId: string, userId: string, details: object): AuditEntryInput {
  return {
    userId: actorId,
    action,
    resource: 'org_member',
    details: JSON.stringify({ orgId, userId, ...details }),
    resourceKind: 'org_member',
    resourceId: `${orgId}:${userId}`,
    organizationId: orgId,
  };
}

/**
 * Registers the org team HTTP routes on the Fastify app. Serves `GET /api/orgs`, `POST /api/orgs`,
 * `GET /api/orgs/:id`, `PUT /api/orgs/:id` and 5 more.
 */
export function registerOrgTeamRoutes(app: FastifyInstance, deps: {
  orgRepo: OrgRepo; teamRepo: TeamRepo; membershipRepo: MembershipRepo;
  /** Records each membership change; the change and its entry commit together. */
  auditChain: AuditChain;
}) {
  // Reads are open to any org member. Each caller sees only the organizations it is bound to: a
  // member those they belong to, an agent credential its own. Only the development System
  // principal, which stands for the whole local installation, may list every organization; any
  // other caller without an organization is refused rather than shown every tenant.
  app.get('/api/orgs', async (request, reply) => {
    const parsed = parseQuery(reply, ListQuerySchema, request.query);
    if (!parsed.ok) return;
    const { limit } = parsed.data;
    const context = request.orgContext;
    if (context) {
      const ids = deps.membershipRepo.findOrgsForUser(context.userId);
      return reply.send({ orgs: deps.orgRepo.findManyForIds(ids).slice(0, limit) });
    }
    if (request.agentOrgId) {
      return reply.send({ orgs: deps.orgRepo.findManyForIds([request.agentOrgId]) });
    }
    if (request.principal?.type === 'System') {
      return reply.send({ orgs: deps.orgRepo.findMany({ page: 1, pageSize: limit }).items });
    }
    return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
  });

  app.post('/api/orgs', { preHandler: adminOnly }, async (request, reply) => {
    const parsed = parseBody(reply, CreateOrgSchema, request.body);
    if (!parsed.ok) return;
    try {
      const org = deps.orgRepo.create(parsed.data);
      return reply.code(201).send(org);
    } catch (e) {
      return reply.code(409).send({ error: { code: 'SLUG_TAKEN', message: (e as Error).message } });
    }
  });

  app.get('/api/orgs/:id', async (request, reply) => {
    const parsedParams = parseParams(reply, OrganizationParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (!assertOrgScope(request, id, reply)) return;
    const org = deps.orgRepo.findById(id);
    if (!org) throw new NotFoundError('org', id);
    return reply.send(org);
  });

  app.put('/api/orgs/:id', { preHandler: adminOnly }, async (request, reply) => {
    const parsedParams = parseParams(reply, OrganizationParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (!assertOrgScope(request, id, reply)) return;
    const parsed = parseBody(reply, UpdateOrgSchema, request.body);
    if (!parsed.ok) return;
    const org = deps.orgRepo.update(id, parsed.data);
    if (!org) throw new NotFoundError('org', id);
    return reply.send(org);
  });

  app.get('/api/orgs/:id/members', async (request, reply) => {
    const parsedParams = parseParams(reply, OrganizationParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (!assertOrgScope(request, id, reply)) return;
    return reply.send({ members: deps.membershipRepo.findOrgMembers(id) });
  });

  app.post('/api/orgs/:id/members', { preHandler: adminOnly }, async (request, reply) => {
    const parsedParams = parseParams(reply, OrganizationParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (!assertOrgScope(request, id, reply)) return;
    const parsed = parseBody(reply, AddOrgMemberSchema, request.body);
    if (!parsed.ok) return;
    // Naming a user of another tenant must not pull them in: that would expose their profile and
    // let this organization's admin mint keys for them. A user from elsewhere answers as missing.
    if (!deps.membershipRepo.belongsToOrg(parsed.data.userId, id)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'User not found' } });
    }
    const { userId, role } = parsed.data;
    // The membership and its audit entry commit together. The entry tells a new member from a
    // role change by the role held before; setting the role a member already holds records nothing.
    const outcome = deps.auditChain.recordChange(
      () => {
        const previousRole = deps.membershipRepo.findOrgRole(id, userId);
        return { previousRole, member: deps.membershipRepo.setRoleKeepingAdmin(id, userId, role) };
      },
      ({ previousRole, member }) => {
        if (member === 'last-admin' || previousRole === role) return null;
        const actorId = request.userId ?? 'system';
        return previousRole === null
          ? memberEntry(actorId, 'org.add_member', id, userId, { role })
          : memberEntry(actorId, 'org.update_member_role', id, userId, { from: previousRole, to: role });
      },
    );
    if (outcome.member === 'last-admin') return reply.code(409).send({ error: LAST_ADMIN_ERROR });
    return reply.code(201).send(outcome.member);
  });

  app.delete('/api/orgs/:orgId/members/:userId', { preHandler: adminOnly }, async (request, reply) => {
    const parsedParams = parseParams(reply, OrganizationMemberParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { orgId, userId } = parsedParams.data;
    if (!assertOrgScope(request, orgId, reply)) return;
    // The removal and its audit entry commit together; the entry keeps the role the member held.
    const { outcome } = deps.auditChain.recordChange(
      () => {
        const role = deps.membershipRepo.findOrgRole(orgId, userId);
        return { role, outcome: deps.membershipRepo.removeKeepingAdmin(orgId, userId) };
      },
      ({ role, outcome: removal }) => removal === 'removed'
        ? memberEntry(request.userId ?? 'system', 'org.remove_member', orgId, userId, { role })
        : null,
    );
    if (outcome === 'last-admin') return reply.code(409).send({ error: LAST_ADMIN_ERROR });
    if (outcome === 'not-member') throw new NotFoundError('org_member', `${orgId}:${userId}`);
    return reply.code(204).send();
  });

  app.get('/api/orgs/:id/teams', async (request, reply) => {
    const parsedParams = parseParams(reply, OrganizationParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (!assertOrgScope(request, id, reply)) return;
    return reply.send({ teams: deps.teamRepo.findByOrgId(id) });
  });

  app.post('/api/orgs/:id/teams', { preHandler: adminOrApprover }, async (request, reply) => {
    const parsedParams = parseParams(reply, OrganizationParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (!assertOrgScope(request, id, reply)) return;
    const parsed = parseBody(reply, CreateTeamSchema, request.body);
    if (!parsed.ok) return;
    const team = deps.teamRepo.create({ orgId: id, name: parsed.data.name });
    return reply.code(201).send(team);
  });
}
