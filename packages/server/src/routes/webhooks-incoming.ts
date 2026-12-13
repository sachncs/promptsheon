import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { CreateIncomingWebhookSchema, UpdateIncomingWebhookSchema } from '@promptsheon/shared';
import type { AuditChain, AuditEntryInput } from '../audit/chain.js';
import {
  IncomingWebhookTargetError,
  type DeliveryRefusal,
  type IncomingWebhookService,
} from '../application/incoming-webhook-service.js';
import { UserQuotaExceededError } from '../application/durable-execution-service.js';
import { ExecutionQueueCapacityError } from '../repos/execution-job.js';
import { requireAdmin } from '../middleware/admin.js';
import { requireOrganizationId } from '../middleware/org-context.js';
import { parseBody, parseParams, parseQuery } from './validate.js';

/** Largest delivery body accepted, in bytes. */
export const MAX_DELIVERY_BYTES = 1_048_576;

/** Path prefix of the public receive route; the auth middleware lets POSTs under it through. */
export const INCOMING_WEBHOOK_RECEIVE_PREFIX = '/api/webhooks/incoming/';

const IdParamsSchema = z.strictObject({ id: z.string().uuid() });
const DeliveriesQuerySchema = z.strictObject({ limit: z.coerce.number().int().min(1).max(200).default(50) });

const REFUSALS: Record<DeliveryRefusal, { status: number; code: string; message: string }> = {
  not_found: { status: 404, code: 'NOT_FOUND', message: 'webhook not found' },
  invalid_signature: { status: 401, code: 'INVALID_SIGNATURE', message: 'signature verification failed' },
  unavailable: { status: 503, code: 'WEBHOOK_UNAVAILABLE', message: 'webhook cannot verify deliveries' },
  event_not_subscribed: { status: 422, code: 'EVENT_NOT_SUBSCRIBED', message: 'webhook does not accept this event type' },
  invalid_payload: { status: 400, code: 'INVALID_PAYLOAD', message: 'payload must be a JSON object' },
  replay: { status: 409, code: 'REPLAY_DETECTED', message: 'delivery already received' },
};

function headerOf(request: FastifyRequest, name: string): string | null {
  const value = request.headers[name];
  return typeof value === 'string' && value !== '' ? value : null;
}

function notFound(reply: FastifyReply): FastifyReply {
  return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'incoming webhook not found' } });
}

function refuse(reply: FastifyReply, refusal: DeliveryRefusal): FastifyReply {
  const { status, code, message } = REFUSALS[refusal];
  return reply.code(status).send({ error: { code, message } });
}

/**
 * Registers incoming webhooks: admin management under `/api/incoming-webhooks`
 * (list, create, update, delete, rotate-secret, deliveries), and the public
 * receive route `POST /api/webhooks/incoming/:id`, authenticated by the
 * delivery's HMAC signature instead of a session or API key.
 */
export async function registerIncomingWebhookRoutes(
  app: FastifyInstance,
  deps: { service: IncomingWebhookService; auditChain: AuditChain },
): Promise<void> {
  const { service, auditChain } = deps;
  const auditEntry = (request: FastifyRequest, organizationId: string, action: string, id: string, details: Record<string, unknown> = {}): AuditEntryInput => ({
    userId: request.userId ?? 'system',
    action: `incoming_webhook.${action}`,
    resource: 'incoming_webhook',
    details: JSON.stringify({ id, ...details }),
    resourceKind: 'incoming_webhook',
    resourceId: id,
    organizationId,
  });
  app.get('/api/incoming-webhooks', { preHandler: requireAdmin() }, async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    return reply.send({ webhooks: service.list(organizationId) });
  });

  app.post('/api/incoming-webhooks', { preHandler: requireAdmin() }, async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseBody(reply, CreateIncomingWebhookSchema, request.body);
    if (!parsed.ok) return;
    try {
      // The webhook, its secret and the audit entry commit together, so a refused POST leaves no unaudited webhook.
      const { webhook, secret } = await service.create(organizationId, request.userId ?? 'system', parsed.data, (write) =>
        auditChain.recordChange(write, ({ webhook: created }) =>
          auditEntry(request, organizationId, 'create', created.id, { workspaceId: created.workspaceId, agentHash: created.agentHash, events: created.events })));
      return reply.code(201).send({ webhook, secret, url: `${INCOMING_WEBHOOK_RECEIVE_PREFIX}${webhook.id}` });
    } catch (error) {
      if (error instanceof IncomingWebhookTargetError) return reply.code(422).send({ error: { code: 'INVALID_TARGET', message: error.message } });
      throw error;
    }
  });

  app.put('/api/incoming-webhooks/:id', { preHandler: requireAdmin() }, async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const params = parseParams(reply, IdParamsSchema, request.params);
    if (!params.ok) return;
    const parsed = parseBody(reply, UpdateIncomingWebhookSchema, request.body);
    if (!parsed.ok) return;
    try {
      // The change and its audit entry commit together, so a refused PUT changed nothing.
      const updated = await service.update(organizationId, params.data.id, parsed.data, (write) =>
        auditChain.recordChange(write, (record) => (record ? auditEntry(request, organizationId, 'update', record.id, parsed.data) : null)));
      if (!updated) return notFound(reply);
      return reply.send(updated);
    } catch (error) {
      if (error instanceof IncomingWebhookTargetError) return reply.code(422).send({ error: { code: 'INVALID_TARGET', message: error.message } });
      throw error;
    }
  });

  app.delete('/api/incoming-webhooks/:id', { preHandler: requireAdmin() }, async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const params = parseParams(reply, IdParamsSchema, request.params);
    if (!params.ok) return;
    // The webhook, its secret and the audit entry go together, so a refused DELETE deleted nothing and its retry is not a 404.
    const removed = auditChain.recordChange(
      () => service.delete(organizationId, params.data.id),
      (deleted) => (deleted ? auditEntry(request, organizationId, 'delete', params.data.id) : null),
    );
    if (!removed) return notFound(reply);
    return reply.code(204).send();
  });

  app.post('/api/incoming-webhooks/:id/rotate-secret', { preHandler: requireAdmin() }, async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const params = parseParams(reply, IdParamsSchema, request.params);
    if (!params.ok) return;
    // The new secret and its audit entry commit together, so a refused rotation leaves the old secret in force.
    const secret = service.rotateSecret(organizationId, params.data.id, request.userId ?? 'system', (write) =>
      auditChain.recordChange(write, (rotated) => (rotated === null ? null : auditEntry(request, organizationId, 'rotate_secret', params.data.id))));
    if (secret === null) return notFound(reply);
    return reply.send({ secret });
  });

  app.get('/api/incoming-webhooks/:id/deliveries', { preHandler: requireAdmin() }, async (request, reply) => {
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const params = parseParams(reply, IdParamsSchema, request.params);
    if (!params.ok) return;
    const query = parseQuery(reply, DeliveriesQuerySchema, request.query);
    if (!query.ok) return;
    const deliveries = service.deliveries(organizationId, params.data.id, query.data.limit);
    if (deliveries === null) return notFound(reply);
    return reply.send({ deliveries });
  });

  // The receive route keeps the exact bytes the sender signed, so it gets its
  // own JSON parser; the scope stops that parser reaching any other route.
  await app.register(async (scope) => {
    scope.removeContentTypeParser(['application/json']);
    scope.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: MAX_DELIVERY_BYTES }, (_request, body, done) => {
      done(null, body);
    });

    // A literal path, so the route inventory and the access matrix name it as registered.
    scope.post('/api/webhooks/incoming/:id', async (request, reply) => {
      const params = IdParamsSchema.safeParse(request.params);
      if (!params.success) return refuse(reply, 'not_found');
      const signatureHeader = headerOf(request, 'x-webhook-signature');
      if (!signatureHeader) {
        return reply.code(401).send({ error: { code: 'MISSING_SIGNATURE', message: 'X-Webhook-Signature header required' } });
      }
      const eventType = headerOf(request, 'x-webhook-event');
      if (!eventType) return reply.code(400).send({ error: { code: 'MISSING_EVENT_TYPE', message: 'X-Webhook-Event header required' } });
      if (!Buffer.isBuffer(request.body) || request.body.length === 0) {
        return reply.code(400).send({ error: { code: 'EMPTY_BODY', message: 'webhook body required' } });
      }

      try {
        const result = service.receive({
          webhookId: params.data.id,
          body: request.body,
          signatureHeader,
          eventType,
          eventId: headerOf(request, 'x-webhook-event-id'),
        });
        if (result.ok) return reply.code(202).send({ deliveryId: result.delivery.id, executionJobId: result.executionJobId });
        if (result.refusal === 'unavailable') request.log.error({ webhookId: params.data.id }, 'incoming webhook has no signing secret');
        return refuse(reply, result.refusal);
      } catch (error) {
        // A sender told the queue is full retries soon; one told a quota is used up waits for the next day.
        // Deliveries run as no person today, so only a run charged to a person can meet a quota.
        if (error instanceof UserQuotaExceededError) {
          return reply.code(429).send({ error: { code: 'USER_QUOTA_EXCEEDED', message: error.message } });
        }
        if (error instanceof ExecutionQueueCapacityError) {
          return reply.code(429).send({ error: { code: 'QUEUE_CAPACITY_EXCEEDED', message: 'execution queue is full; retry later' } });
        }
        throw error;
      }
    });
  });
}
