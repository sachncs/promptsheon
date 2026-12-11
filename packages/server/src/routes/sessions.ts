import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppendSessionMessagesSchema, CreateSessionSchema } from '@promptsheon/shared';
import { SessionFullError, type ConversationSessionRepo } from '../repos/conversation-session.js';
import { parseBody, parseParams } from './validate.js';
import { requireOrganizationId } from '../middleware/org-context.js';

const SessionParamsSchema = z.object({ id: z.string().uuid() });

const NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'Session not found' } };

/**
 * Registers the session HTTP routes on the Fastify app. Serves `POST /api/sessions`, `GET
 * /api/sessions/:id`, `POST /api/sessions/:id/messages`, `DELETE /api/sessions/:id`.
 *
 * Sessions belong to the caller's organization; another organization's session answers 404.
 * An append that would take a session past its message limit answers 409 `SESSION_FULL`.
 */
export function registerSessionRoutes(app: FastifyInstance, deps: { sessions: ConversationSessionRepo }) {
  app.post('/api/sessions', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseBody(reply, CreateSessionSchema, request.body);
    if (!parsed.ok) return;
    return reply.code(201).send(deps.sessions.create(organizationId));
  });

  app.get('/api/sessions/:id', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, SessionParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const session = deps.sessions.get(parsedParams.data.id, organizationId);
    if (!session) return reply.code(404).send(NOT_FOUND);
    return reply.send(session);
  });

  app.post('/api/sessions/:id/messages', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, SessionParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const parsed = parseBody(reply, AppendSessionMessagesSchema, request.body);
    if (!parsed.ok) return;
    try {
      const session = deps.sessions.appendMessages(parsedParams.data.id, organizationId, parsed.data.messages);
      if (!session) return reply.code(404).send(NOT_FOUND);
      return reply.send(session);
    } catch (error) {
      if (error instanceof SessionFullError) return reply.code(409).send({ error: { code: 'SESSION_FULL', message: error.message } });
      throw error;
    }
  });

  app.delete('/api/sessions/:id', async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsedParams = parseParams(reply, SessionParamsSchema, request.params);
    if (!parsedParams.ok) return;
    if (!deps.sessions.delete(parsedParams.data.id, organizationId)) return reply.code(404).send(NOT_FOUND);
    return reply.code(204).send();
  });
}
