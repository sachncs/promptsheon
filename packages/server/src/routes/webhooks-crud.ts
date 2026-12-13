import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { parseBody, parseParams } from './validate.js';
import type { AuditChain } from '../audit/chain.js';
import { requireAdmin } from '../middleware/admin.js';
import { OutgoingWebhookRepo, type OutgoingWebhookRecord } from '../repos/outgoing-webhook.js';
import { organizationIdOf } from '../middleware/org-context.js';

/**
 * Outgoing-webhook subscription store. The frontend `/app/webhooks` page
 * exposes a CRUD UI; today every request 404s because the backend only
 * registers /api/webhooks/incoming/:id for receiver-side signature
 * verification. This file closes that gap with a small in-memory
 * registry used only by isolated route tests. Production wiring uses the
 * SQLite-backed OutgoingWebhookRepo.
 */
export type OutgoingWebhook = OutgoingWebhookRecord;

const HttpUrl = z
  .string()
  .min(8)
  .max(2000)
  .refine((s) => /^https?:\/\//.test(s), { message: 'url must use http or https' });

const CreateWebhookSchema = z.object({
  organizationId: z.string().uuid(),
  label: z.string().min(1).max(120),
  url: HttpUrl,
  events: z.array(z.string().min(1).max(120)).min(1).max(64),
});

const UpdateWebhookSchema = z.object({
  url: HttpUrl.optional(),
  events: z.array(z.string().min(1).max(120)).min(1).max(64).optional(),
  active: z.boolean().optional(),
});

const WebhookParamsSchema = z.object({
  id: z.string().uuid(),
});

/** Storage port for managing outgoing webhooks of an organization. */
export class WebhookCrudStore {
  private readonly items = new Map<string, OutgoingWebhook>();

  listByOrg(orgId: string): OutgoingWebhook[] {
    return Array.from(this.items.values()).filter((w) => w.organizationId === orgId);
  }

  get(id: string, organizationId?: string): OutgoingWebhook | null {
    const item = this.items.get(id);
    return item && (!organizationId || item.organizationId === organizationId) ? item : null;
  }

  create(data: Omit<OutgoingWebhook, 'id' | 'createdAt' | 'updatedAt'>): OutgoingWebhook {
    const now = new Date().toISOString();
    const item: OutgoingWebhook = {
      id: randomUUID(),
      createdAt: now,
      updatedAt: now,
      ...data,
    };
    this.items.set(item.id, item);
    return item;
  }

  update(id: string, organizationId: string, data: Partial<Pick<OutgoingWebhook, 'url' | 'events' | 'active'>>): OutgoingWebhook | null {
    const existing = this.get(id, organizationId);
    if (!existing) return null;
    const updated: OutgoingWebhook = {
      ...existing,
      ...data,
      updatedAt: new Date().toISOString(),
    };
    this.items.set(id, updated);
    return updated;
  }

  delete(id: string, organizationId: string): boolean {
    const existing = this.get(id, organizationId);
    return existing ? this.items.delete(id) : false;
  }
}

type WebhookStore = Pick<OutgoingWebhookRepo, 'listByOrg' | 'create' | 'update' | 'delete'>;

function actorOf(request: FastifyRequest): string {
  return request.userId ?? 'system';
}

/**
 * Registers the webhook crud HTTP routes on the Fastify app. Serves `GET /api/webhooks`, `POST
 * /api/webhooks`, `PUT /api/webhooks/:id`, `DELETE /api/webhooks/:id`.
 */
export function registerWebhookCrudRoutes(
  app: FastifyInstance,
  deps: { auditChain: AuditChain; repo?: OutgoingWebhookRepo; store?: WebhookCrudStore },
): { store: WebhookStore } {
  const store: WebhookStore = deps.repo ?? deps.store ?? new WebhookCrudStore();

  app.get('/api/webhooks', { preHandler: requireAdmin() }, async (request, reply) => {
    const orgId = organizationIdOf(request);
    if (!orgId) {
      return reply
        .code(401)
        .send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    }
    return reply.send({ webhooks: store.listByOrg(orgId) });
  });

  app.post('/api/webhooks', { preHandler: requireAdmin() }, async (request, reply) => {
    const parsed = parseBody(reply, CreateWebhookSchema, request.body);
    if (!parsed.ok) return;
    const orgId = organizationIdOf(request);
    if (!orgId) {
      return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    }
    if (parsed.data.organizationId !== orgId) {
      return reply.code(403).send({ error: { code: 'ORG_MISMATCH', message: 'organization does not match request context' } });
    }
    // The webhook and its audit entry commit together, so a refused POST leaves no unaudited webhook behind its retry.
    const item = deps.auditChain.recordChange(
      () => store.create({ ...parsed.data, active: true, createdBy: actorOf(request) }),
      (created) => ({ userId: actorOf(request), action: 'webhook.create', resource: 'webhook', details: JSON.stringify({ id: created.id, target: webhookTarget(created.url), events: created.events }), resourceKind: 'webhook', resourceId: created.id, organizationId: orgId }),
    );
    return reply.code(201).send(item);
  });

  app.put('/api/webhooks/:id', { preHandler: requireAdmin() }, async (request, reply) => {
    const orgId = organizationIdOf(request);
    if (!orgId) return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    const parsedParams = parseParams(reply, WebhookParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    const parsed = parseBody(reply, UpdateWebhookSchema, request.body);
    if (!parsed.ok) return;
    const updated = deps.auditChain.recordChange(
      () => store.update(id, orgId, parsed.data),
      (webhook) => webhook
        ? { userId: actorOf(request), action: 'webhook.update', resource: 'webhook', details: JSON.stringify(webhookChangeDetails(id, parsed.data)), resourceKind: 'webhook', resourceId: id, organizationId: orgId }
        : null,
    );
    if (!updated) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'webhook not found' } });
    }
    return reply.send(updated);
  });

  app.delete('/api/webhooks/:id', { preHandler: requireAdmin() }, async (request, reply) => {
    const orgId = organizationIdOf(request);
    if (!orgId) return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    const parsedParams = parseParams(reply, WebhookParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    // The delete and its audit entry commit together, so a refused DELETE deleted nothing and its retry is not a 404.
    const removed = deps.auditChain.recordChange(
      () => store.delete(id, orgId),
      (deleted) => deleted
        ? { userId: actorOf(request), action: 'webhook.delete', resource: 'webhook', details: JSON.stringify({ id }), resourceKind: 'webhook', resourceId: id, organizationId: orgId }
        : null,
    );
    if (!removed) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'webhook not found' } });
    }
    return reply.code(204).send();
  });

  return { store };
}

/**
 * The part of a webhook URL an audit entry keeps: its origin. A webhook's
 * path and query often are its credential (a Slack or Teams hook URL is a
 * bearer secret), and the audit log is retained and replicated far longer
 * than the webhook lives.
 */
function webhookTarget(url: string): string {
  return URL.canParse(url) ? new URL(url).origin : 'unparseable';
}

/** The audit details of a webhook update, with any new URL reduced to its origin. */
function webhookChangeDetails(id: string, change: Record<string, unknown>): Record<string, unknown> {
  const { url, ...rest } = change;
  return typeof url === 'string' ? { id, ...rest, target: webhookTarget(url) } : { id, ...rest };
}
