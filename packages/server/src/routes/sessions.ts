import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { SessionStore } from '../sessions/store.js';
import { parseBody, parseParams } from './validate.js';
import { requireOrganizationId } from '../middleware/org-context.js';

const CreateSessionSchema = z.object({}).strict();
const SessionParamsSchema = z.object({ id: z.string().uuid() });

const AppendSchema = z.object({
  messages: z.array(z.object({
    role: z.enum(['user', 'assistant']),
    content: z.array(z.object({ text: z.string() })),
  })),
});

const NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'Session not found' } };

/**
 * Registers the session HTTP routes on the Fastify app. Serves `POST /api/sessions`, `GET
 * /api/sessions/:id`, `POST /api/sessions/:id/messages`, `DELETE /api/sessions/:id`.
 *
 * Sessions belong to the caller's organization; another organization's session answers 404.
 */
export function registerSessionRoutes(app: FastifyInstance, deps: { store: SessionStore }) {
  app.post('/api/sessions', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseBody(reply, CreateSessionSchema, request.body);
    if (!parsed.ok) return;
    const session = await deps.store.create(organizationId);
    return reply.code(201).send(session);
  });

  app.get('/api/sessions/:id', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, SessionParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const session = deps.store.get(id, organizationId);
    if (!session) return reply.code(404).send(NOT_FOUND);
    return reply.send(session);
  });

  app.post('/api/sessions/:id/messages', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, SessionParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, AppendSchema, request.body);
    if (!parsed.ok) return;
    const session = await deps.store.appendMessages(id, organizationId, parsed.data.messages);
    if (!session) return reply.code(404).send(NOT_FOUND);
    return reply.send(session);
  });

  app.delete('/api/sessions/:id', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, SessionParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const ok = await deps.store.delete(id, organizationId);
    if (!ok) return reply.code(404).send(NOT_FOUND);
    return reply.code(204).send();
  });
}
