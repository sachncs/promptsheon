import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { CreatePreconditionSchema, UpdatePreconditionSchema, type Precondition } from '@promptsheon/shared';
import type { AuditChain } from '../audit/chain.js';
import type { PreconditionRepo } from '../repos/precondition.js';
import { parseCommandLine, validateArgv } from '../preconditions/argv.js';
import type { ExecutableAllowList } from '../preconditions/executables.js';
import { parseBody, parseParams, parseQuery } from './validate.js';
import { actingMemberId, requireOrganizationId } from '../middleware/org-context.js';

const ListPreconditionsQuerySchema = z.object({
  capabilityId: z.string().min(1).optional(),
});

const PreconditionParamsSchema = z.object({ id: z.string().trim().min(1).max(255) });

/** What the precondition routes need. */
export interface PreconditionRouteDeps {
  repo: PreconditionRepo;
  auditChain: Pick<AuditChain, 'recordChange'>;
  /** The programs the operator allows; an enabled precondition must name one. */
  executables: ExecutableAllowList;
}

/** The argv a body asks for, from `argv` or from `command` split once; undefined when it names neither. */
function argvOfBody(body: { argv?: string[] | undefined; command?: string | undefined }): { ok: true; argv: string[] | undefined } | { ok: false; reason: string } {
  if (body.argv !== undefined) return validateArgv(body.argv);
  if (body.command !== undefined) return parseCommandLine(body.command);
  return { ok: true, argv: undefined };
}

function sendInvalidCommand(reply: FastifyReply, reason: string): FastifyReply {
  return reply.code(422).send({ error: { code: 'INVALID_COMMAND', message: reason } });
}

/**
 * Refuses an enabled precondition whose program the operator did not allow
 * (422 `EXECUTABLE_NOT_ALLOWED`), so an admin learns at once what would
 * otherwise refuse every invocation. A disabled one may name any program: it
 * never runs, and enabling it checks again.
 */
function sendDisallowedProgram(reply: FastifyReply, executables: ExecutableAllowList, argv: readonly string[], enabled: boolean): FastifyReply | null {
  const program = argv[0];
  if (!enabled) return null;
  if (program === undefined) return sendInvalidCommand(reply, 'an enabled precondition needs an argv; give it argv or command');
  const refusal = executables.refusalOf(program);
  return refusal === null ? null : reply.code(422).send({ error: { code: 'EXECUTABLE_NOT_ALLOWED', message: refusal } });
}

/** The audit details of a precondition as written: what it runs, how long it may take and whether it is on. */
function auditFieldsOf(precondition: Precondition): Record<string, unknown> {
  const { id, capabilityId, name, argv, timeoutSec, enabled } = precondition;
  return { id, capabilityId, name, argv, timeoutSec, enabled };
}

/**
 * Registers the precondition HTTP routes on the Fastify app: `GET
 * /api/preconditions`, `GET /api/preconditions/:id`, and the admin-only
 * `POST /api/preconditions`, `PUT /api/preconditions/:id` and `DELETE
 * /api/preconditions/:id` (the access matrix keeps others out). A
 * precondition runs on the server before every invocation of its capability,
 * so each write is appended to the audit chain in the same transaction.
 */
export function registerPreconditionRoutes(app: FastifyInstance, deps: PreconditionRouteDeps) {
  const { repo, auditChain, executables } = deps;

  app.get('/api/preconditions', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseQuery(reply, ListPreconditionsQuerySchema, request.query);
    if (!parsed.ok) return;
    const { capabilityId } = parsed.data;
    if (capabilityId) return reply.send(repo.findByCapabilityIdInOrg(capabilityId, organizationId));
    return reply.send([]);
  });

  app.get('/api/preconditions/:id', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, PreconditionParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const item = repo.findByIdInOrg(parsedParams.data.id, organizationId);
    if (!item) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    return reply.send(item);
  });

  app.post('/api/preconditions', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseBody(reply, CreatePreconditionSchema, request.body);
    if (!parsed.ok) return;
    const argv = argvOfBody(parsed.data);
    if (!argv.ok) return sendInvalidCommand(reply, argv.reason);
    if (argv.argv === undefined) return sendInvalidCommand(reply, 'argv or command is required');
    const { capabilityId, name, timeoutSec, enabled } = parsed.data;
    const refused = sendDisallowedProgram(reply, executables, argv.argv, enabled);
    if (refused) return refused;
    const item = auditChain.recordChange(
      () => repo.createInOrg({ capabilityId, name, argv: argv.argv!, timeoutSec, enabled }, organizationId),
      (created) => created
        ? { userId: actingMemberId(request), action: 'precondition.create', resource: 'precondition', details: JSON.stringify(auditFieldsOf(created)), resourceKind: 'precondition', resourceId: created.id, organizationId }
        : null,
    );
    if (!item) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'capability not found' } });
    return reply.code(201).send(item);
  });

  app.put('/api/preconditions/:id', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, PreconditionParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, UpdatePreconditionSchema, request.body);
    if (!parsed.ok) return;
    const argv = argvOfBody(parsed.data);
    if (!argv.ok) return sendInvalidCommand(reply, argv.reason);
    const existing = repo.findByIdInOrg(id, organizationId);
    if (!existing) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'precondition not found' } });
    const refused = sendDisallowedProgram(reply, executables, argv.argv ?? existing.argv, parsed.data.enabled ?? existing.enabled);
    if (refused) return refused;
    const { name, timeoutSec, enabled } = parsed.data;
    const change = {
      ...(name === undefined ? {} : { name }),
      ...(argv.argv === undefined ? {} : { argv: argv.argv }),
      ...(timeoutSec === undefined ? {} : { timeoutSec }),
      ...(enabled === undefined ? {} : { enabled }),
    };
    const updated = auditChain.recordChange(
      () => repo.updateInOrg(id, organizationId, change),
      (after) => after
        ? { userId: actingMemberId(request), action: 'precondition.update', resource: 'precondition', details: JSON.stringify({ before: auditFieldsOf(existing), after: auditFieldsOf(after) }), resourceKind: 'precondition', resourceId: id, organizationId }
        : null,
    );
    if (!updated) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'precondition not found' } });
    return reply.send(updated);
  });

  app.delete('/api/preconditions/:id', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, PreconditionParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const existing = repo.findByIdInOrg(id, organizationId);
    // Deleting what is not there answers as a delete did; nothing changed, so nothing is audited.
    auditChain.recordChange(
      () => repo.deleteInOrg(id, organizationId),
      (deleted) => deleted && existing
        ? { userId: actingMemberId(request), action: 'precondition.delete', resource: 'precondition', details: JSON.stringify(auditFieldsOf(existing)), resourceKind: 'precondition', resourceId: id, organizationId }
        : null,
    );
    return reply.code(204).send();
  });
}
