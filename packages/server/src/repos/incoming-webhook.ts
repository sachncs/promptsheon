import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';

/**
 * An organization's incoming webhook: a signed endpoint that starts a durable
 * execution of one agent in one of its workspaces.
 */
export interface IncomingWebhookRecord {
  id: string;
  organizationId: string;
  workspaceId: string;
  label: string;
  /** Agent specification the webhook runs, by content hash. */
  agentHash: string;
  /** Event types (`X-Webhook-Event`) the webhook accepts. */
  events: string[];
  /** Agent input name to dotted path in the JSON payload; empty passes the payload as the inputs. */
  inputMapping: Record<string, string>;
  active: boolean;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

/** A verified delivery to an incoming webhook and the execution job it started. */
export interface IncomingWebhookDelivery {
  id: string;
  webhookId: string;
  organizationId: string;
  eventType: string;
  eventId: string | null;
  executionJobId: string | null;
  receivedAt: string;
}

/** Raised when a delivery's signature was already accepted for the webhook. */
export class DuplicateDeliveryError extends Error {
  constructor(webhookId: string) {
    super(`delivery already received for incoming webhook ${webhookId}`);
    this.name = 'DuplicateDeliveryError';
  }
}

const WebhookRowSchema = z.object({
  id: z.string(),
  organization_id: z.string(),
  workspace_id: z.string(),
  label: z.string(),
  agent_hash: z.string(),
  events_json: z.string(),
  input_mapping_json: z.string(),
  active: z.number(),
  created_at: z.string(),
  updated_at: z.string(),
  created_by: z.string(),
});

const DeliveryRowSchema = z.object({
  id: z.string(),
  webhook_id: z.string(),
  organization_id: z.string(),
  event_type: z.string(),
  event_id: z.string().nullable(),
  execution_job_id: z.string().nullable(),
  received_at: z.string(),
});

const EventsSchema = z.array(z.string());
const InputMappingSchema = z.record(z.string(), z.string());

const WEBHOOK_COLUMNS = `id, organization_id, workspace_id, label, agent_hash, events_json, input_mapping_json,
  active, created_at, updated_at, created_by`;
const DELIVERY_COLUMNS = 'id, webhook_id, organization_id, event_type, event_id, execution_job_id, received_at';

function toWebhook(row: unknown): IncomingWebhookRecord {
  const parsed = WebhookRowSchema.parse(row);
  return {
    id: parsed.id,
    organizationId: parsed.organization_id,
    workspaceId: parsed.workspace_id,
    label: parsed.label,
    agentHash: parsed.agent_hash,
    events: EventsSchema.parse(JSON.parse(parsed.events_json)),
    inputMapping: InputMappingSchema.parse(JSON.parse(parsed.input_mapping_json)),
    active: parsed.active === 1,
    createdAt: parsed.created_at,
    updatedAt: parsed.updated_at,
    createdBy: parsed.created_by,
  };
}

function toDelivery(row: unknown): IncomingWebhookDelivery {
  const parsed = DeliveryRowSchema.parse(row);
  return {
    id: parsed.id,
    webhookId: parsed.webhook_id,
    organizationId: parsed.organization_id,
    eventType: parsed.event_type,
    eventId: parsed.event_id,
    executionJobId: parsed.execution_job_id,
    receivedAt: parsed.received_at,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'SQLITE_CONSTRAINT_UNIQUE';
}

/** Durable, organization-scoped store for incoming webhooks and their deliveries. */
export class IncomingWebhookRepo {
  constructor(private readonly db: Database.Database) {}

  listByOrg(organizationId: string): IncomingWebhookRecord[] {
    return this.db
      .prepare(`SELECT ${WEBHOOK_COLUMNS} FROM incoming_webhooks WHERE organization_id = ? ORDER BY created_at DESC, id`)
      .all(organizationId)
      .map(toWebhook);
  }

  get(id: string, organizationId: string): IncomingWebhookRecord | null {
    const row = this.db
      .prepare(`SELECT ${WEBHOOK_COLUMNS} FROM incoming_webhooks WHERE id = ? AND organization_id = ?`)
      .get(id, organizationId);
    return row === undefined ? null : toWebhook(row);
  }

  /**
   * The webhook a public delivery names, before its organization is known.
   * Only the receive path may use this, and it must verify the delivery's
   * signature before trusting anything else about the request.
   */
  findForDelivery(id: string): IncomingWebhookRecord | null {
    const row = this.db.prepare(`SELECT ${WEBHOOK_COLUMNS} FROM incoming_webhooks WHERE id = ?`).get(id);
    return row === undefined ? null : toWebhook(row);
  }

  create(input: Omit<IncomingWebhookRecord, 'id' | 'createdAt' | 'updatedAt'>): IncomingWebhookRecord {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(`INSERT INTO incoming_webhooks (${WEBHOOK_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        id,
        input.organizationId,
        input.workspaceId,
        input.label,
        input.agentHash,
        JSON.stringify(input.events),
        JSON.stringify(input.inputMapping),
        input.active ? 1 : 0,
        now,
        now,
        input.createdBy,
      );
    return { ...input, id, createdAt: now, updatedAt: now };
  }

  update(
    id: string,
    organizationId: string,
    input: Partial<Pick<IncomingWebhookRecord, 'label' | 'agentHash' | 'events' | 'inputMapping' | 'active'>>,
  ): IncomingWebhookRecord | null {
    const existing = this.get(id, organizationId);
    if (!existing) return null;
    const updated: IncomingWebhookRecord = { ...existing, ...input, updatedAt: new Date().toISOString() };
    this.db
      .prepare(
        `UPDATE incoming_webhooks
            SET label = ?, agent_hash = ?, events_json = ?, input_mapping_json = ?, active = ?, updated_at = ?
          WHERE id = ? AND organization_id = ?`,
      )
      .run(
        updated.label,
        updated.agentHash,
        JSON.stringify(updated.events),
        JSON.stringify(updated.inputMapping),
        updated.active ? 1 : 0,
        updated.updatedAt,
        id,
        organizationId,
      );
    return updated;
  }

  delete(id: string, organizationId: string): boolean {
    return this.db.prepare('DELETE FROM incoming_webhooks WHERE id = ? AND organization_id = ?').run(id, organizationId).changes === 1;
  }

  /**
   * Records a verified delivery.
   *
   * @throws DuplicateDeliveryError when the same signature was already accepted.
   */
  recordDelivery(input: {
    webhook: IncomingWebhookRecord;
    signatureDigest: string;
    eventType: string;
    eventId: string | null;
  }): IncomingWebhookDelivery {
    const delivery: IncomingWebhookDelivery = {
      id: randomUUID(),
      webhookId: input.webhook.id,
      organizationId: input.webhook.organizationId,
      eventType: input.eventType,
      eventId: input.eventId,
      executionJobId: null,
      receivedAt: new Date().toISOString(),
    };
    try {
      this.db
        .prepare(
          `INSERT INTO incoming_webhook_deliveries
             (id, webhook_id, organization_id, signature_digest, event_type, event_id, execution_job_id, received_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(delivery.id, delivery.webhookId, delivery.organizationId, input.signatureDigest, delivery.eventType, delivery.eventId, delivery.receivedAt);
    } catch (error) {
      if (isUniqueViolation(error)) throw new DuplicateDeliveryError(input.webhook.id);
      throw error;
    }
    return delivery;
  }

  /** Links a delivery to the execution job it started. */
  attachExecutionJob(deliveryId: string, organizationId: string, executionJobId: string): void {
    this.db
      .prepare('UPDATE incoming_webhook_deliveries SET execution_job_id = ? WHERE id = ? AND organization_id = ?')
      .run(executionJobId, deliveryId, organizationId);
  }

  /** Forgets a delivery whose execution could not be started, so the sender may retry it. */
  deleteDelivery(deliveryId: string, organizationId: string): void {
    this.db.prepare('DELETE FROM incoming_webhook_deliveries WHERE id = ? AND organization_id = ?').run(deliveryId, organizationId);
  }

  listDeliveries(webhookId: string, organizationId: string, limit: number): IncomingWebhookDelivery[] {
    return this.db
      .prepare(
        `SELECT ${DELIVERY_COLUMNS} FROM incoming_webhook_deliveries
          WHERE webhook_id = ? AND organization_id = ?
          ORDER BY received_at DESC, id
          LIMIT ?`,
      )
      .all(webhookId, organizationId, limit)
      .map(toDelivery);
  }

  /** Deletes deliveries received before `cutoff` (ISO-8601); returns how many. */
  pruneDeliveries(cutoff: string): number {
    return this.db.prepare('DELETE FROM incoming_webhook_deliveries WHERE received_at < ?').run(cutoff).changes;
  }
}
