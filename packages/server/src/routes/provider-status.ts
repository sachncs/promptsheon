import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ProviderNotConfiguredError, type ProviderStatusService } from '../application/provider-status-service.js';
import { operatorOnlyError } from '../middleware/admin.js';
import { requireOrganizationId } from '../middleware/org-context.js';
import { registerRouteDoc } from '../openapi.js';
import { abortOnClientDisconnect } from './client-disconnect.js';

/** Collaborators of {@link registerProviderStatusRoutes}. */
export interface ProviderStatusRouteDeps {
  service: ProviderStatusService;
  /** Whether the caller operates the platform: the provider and its key serve every organization. */
  platformOperator: (request: FastifyRequest) => boolean;
}

/**
 * Registers `GET /api/provider/status`, which names the install's model
 * provider and model, whether its key is stored and how the caller's
 * organization's newest model call went, and `POST /api/provider/test`,
 * which makes one minimal model call (`200` with `outcome: 'failed'` when the
 * provider or the cost caps refuse it; `409 PROVIDER_NOT_CONFIGURED` when
 * there is nothing to test). Both are for platform operators (403
 * `OPERATOR_ONLY` otherwise). Neither ever answers with the key or the vault
 * reference it is kept under; a key is replaced through `POST /api/bootstrap/llm`.
 */
export function registerProviderStatusRoutes(app: FastifyInstance, deps: ProviderStatusRouteDeps): void {
  const operatorOnly = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!deps.platformOperator(request)) return reply.code(403).send(operatorOnlyError('The model provider'));
  };

  app.get('/api/provider/status', { preHandler: operatorOnly }, async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    return reply.send(await deps.service.status(organizationId));
  });
  registerRouteDoc({
    method: 'get', path: '/api/provider/status', tags: ['settings'],
    summary: "The install's model provider and model, whether its key is stored, and the caller's organization's newest model call; never the key",
  });

  app.post('/api/provider/test', { preHandler: operatorOnly }, async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    try {
      return reply.send(await deps.service.testConnection(organizationId, abortOnClientDisconnect(reply)));
    } catch (error) {
      if (error instanceof ProviderNotConfiguredError) {
        return reply.code(409).send({ error: { code: 'PROVIDER_NOT_CONFIGURED', message: error.message } });
      }
      throw error;
    }
  });
  registerRouteDoc({
    method: 'post', path: '/api/provider/test', tags: ['settings'],
    summary: 'Test the model provider with one minimal call, capped and booked in the cost ledger; a failure is reported in the answer',
  });
}
