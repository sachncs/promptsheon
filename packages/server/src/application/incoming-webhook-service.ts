import { createHash, randomBytes } from 'node:crypto';
import { NotFoundError } from '@promptsheon/shared';
import {
  DuplicateDeliveryError,
  type IncomingWebhookDelivery,
  type IncomingWebhookRecord,
  type IncomingWebhookRepo,
} from '../repos/incoming-webhook.js';
import type { VaultRepo } from '../repos/vault.js';
import type { WorkspaceRepo } from '../repos/workspace.js';
import type { ExecutionJob } from '../repos/execution-job.js';
import { parseSignatureHeader, verifyWebhookSignature } from '../webhooks/verify.js';

/** How far a delivery's signed timestamp may be from the server clock. */
export const INCOMING_WEBHOOK_TOLERANCE_SEC = 300;

/** How long verified deliveries are kept; well past the replay window. */
export const INCOMING_WEBHOOK_DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Vault name of an incoming webhook's signing secret. */
export function incomingWebhookSecretName(webhookId: string): string {
  return `incoming-webhook/${webhookId}`;
}

/** Raised when a webhook names a workspace or agent its organization cannot run. */
export class IncomingWebhookTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IncomingWebhookTargetError';
  }
}

/** Why a delivery was refused, in the order the checks run. */
export type DeliveryRefusal =
  | 'not_found'
  | 'invalid_signature'
  | 'unavailable'
  | 'event_not_subscribed'
  | 'invalid_payload'
  | 'replay';

/** Outcome of {@link IncomingWebhookService.receive}. */
export type DeliveryResult =
  | { ok: true; delivery: IncomingWebhookDelivery; executionJobId: string }
  | { ok: false; refusal: DeliveryRefusal };

/** A delivery as it arrived: the raw body bytes are what the sender signed. */
export interface IncomingDelivery {
  webhookId: string;
  body: Buffer;
  signatureHeader: string;
  eventType: string;
  eventId: string | null;
}

type Configuration = Pick<IncomingWebhookRecord, 'label' | 'agentHash' | 'events' | 'inputMapping'>;

/** A webhook just created, with the signing secret shown only this once. */
export interface CreatedIncomingWebhook {
  webhook: IncomingWebhookRecord;
  secret: string;
}

/** Dependencies of {@link IncomingWebhookService}. */
export interface IncomingWebhookServiceDeps {
  repo: IncomingWebhookRepo;
  vault: Pick<VaultRepo, 'set' | 'resolve' | 'delete'>;
  workspaces: Pick<WorkspaceRepo, 'findByIdInOrg'>;
  /** Resolves an agent specification in a workspace; rejects with `NotFoundError` when absent. */
  agents: { get(workspaceId: string, hash: string): Promise<unknown> };
  executions: {
    enqueue(input: {
      organizationId: string;
      actorId?: string | null;
      workspaceId: string;
      agentHash: string;
      inputs: Record<string, unknown>;
      idempotencyKey: string;
    }): ExecutionJob;
  };
}

function newSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Agent inputs for a payload: each mapped input takes the value at its dotted
 * path, following own properties only; an unmapped webhook passes the payload.
 */
function inputsFor(mapping: Record<string, string>, payload: Record<string, unknown>): Record<string, unknown> {
  const entries = Object.entries(mapping);
  if (entries.length === 0) return payload;
  const inputs: Record<string, unknown> = {};
  for (const [input, path] of entries) {
    let value: unknown = payload;
    for (const segment of path.split('.')) {
      value = typeof value === 'object' && value !== null && Object.hasOwn(value, segment)
        ? (value as Record<string, unknown>)[segment]
        : undefined;
    }
    if (value !== undefined) inputs[input] = value;
  }
  return inputs;
}

/**
 * Incoming webhooks: organization-scoped configuration, and the public
 * receive path that verifies a delivery and starts a durable execution.
 */
export class IncomingWebhookService {
  constructor(private readonly deps: IncomingWebhookServiceDeps) {}

  list(organizationId: string): IncomingWebhookRecord[] {
    return this.deps.repo.listByOrg(organizationId);
  }

  get(organizationId: string, id: string): IncomingWebhookRecord | null {
    return this.deps.repo.get(id, organizationId);
  }

  /**
   * Creates a webhook and its signing secret once the workspace and agent are
   * confirmed runnable. The secret is returned only here and by
   * {@link rotateSecret}; afterwards it is readable only in the vault. The
   * webhook and its secret are written inside `commit`, which a caller uses to
   * record the creation in the same transaction, such as with
   * `AuditChain.recordChange`; by default it simply runs.
   *
   * @throws IncomingWebhookTargetError when the workspace or agent is not the organization's.
   */
  async create(
    organizationId: string,
    actorId: string,
    input: Configuration & { workspaceId: string },
    commit: (write: () => CreatedIncomingWebhook) => CreatedIncomingWebhook = (write) => write(),
  ): Promise<CreatedIncomingWebhook> {
    await this.assertRunnable(organizationId, input.workspaceId, input.agentHash);
    return commit(() => {
      const webhook = this.deps.repo.create({ ...input, organizationId, active: true, createdBy: actorId });
      const secret = newSecret();
      try {
        this.deps.vault.set(organizationId, incomingWebhookSecretName(webhook.id), secret, actorId);
      } catch (error) {
        // Outside a transaction nothing else would remove a webhook that has no secret to verify with.
        this.deps.repo.delete(webhook.id, organizationId);
        throw error;
      }
      return { webhook, secret };
    });
  }

  /**
   * Changes a webhook's configuration once any new agent is confirmed
   * runnable. The write runs inside `commit`, which a caller uses to record
   * the change in the same transaction, such as with
   * `AuditChain.recordChange`; by default it simply runs.
   *
   * @throws IncomingWebhookTargetError when a new agent is not in the webhook's workspace.
   */
  async update(
    organizationId: string,
    id: string,
    input: Partial<Configuration & { active: boolean }>,
    commit: (write: () => IncomingWebhookRecord | null) => IncomingWebhookRecord | null = (write) => write(),
  ): Promise<IncomingWebhookRecord | null> {
    const existing = this.deps.repo.get(id, organizationId);
    if (!existing) return null;
    if (input.agentHash !== undefined && input.agentHash !== existing.agentHash) {
      await this.assertRunnable(organizationId, existing.workspaceId, input.agentHash);
    }
    return commit(() => this.deps.repo.update(id, organizationId, input));
  }

  /** Deletes a webhook, its deliveries and its signing secret. */
  delete(organizationId: string, id: string): boolean {
    const removed = this.deps.repo.delete(id, organizationId);
    if (removed) this.deps.vault.delete(organizationId, incomingWebhookSecretName(id));
    return removed;
  }

  /**
   * Replaces a webhook's signing secret; deliveries signed with the old one are
   * refused. Returns null when the organization has no such webhook. The read
   * and the write run inside `commit`, as in {@link create}.
   */
  rotateSecret(
    organizationId: string,
    id: string,
    actorId: string,
    commit: (write: () => string | null) => string | null = (write) => write(),
  ): string | null {
    return commit(() => {
      if (!this.deps.repo.get(id, organizationId)) return null;
      const secret = newSecret();
      this.deps.vault.set(organizationId, incomingWebhookSecretName(id), secret, actorId);
      return secret;
    });
  }

  deliveries(organizationId: string, id: string, limit: number): IncomingWebhookDelivery[] | null {
    if (!this.deps.repo.get(id, organizationId)) return null;
    return this.deps.repo.listDeliveries(id, organizationId, limit);
  }

  /**
   * Verifies a delivery and enqueues the webhook's agent. Nothing about the
   * request is trusted, or parsed, before its signature verifies. A delivery
   * whose execution cannot be enqueued is forgotten so the sender can retry,
   * and the enqueue error propagates.
   */
  receive(request: IncomingDelivery): DeliveryResult {
    const webhook = this.deps.repo.findForDelivery(request.webhookId);
    if (!webhook || !webhook.active) return { ok: false, refusal: 'not_found' };
    const signature = parseSignatureHeader(request.signatureHeader);
    if (!signature) return { ok: false, refusal: 'invalid_signature' };
    const secret = this.deps.vault.resolve(webhook.organizationId, incomingWebhookSecretName(webhook.id));
    if (secret === null) return { ok: false, refusal: 'unavailable' };
    const verified = verifyWebhookSignature({
      body: request.body,
      signature: signature.signature,
      secret,
      timestamp: signature.timestamp,
      toleranceSec: INCOMING_WEBHOOK_TOLERANCE_SEC,
    });
    if (!verified) return { ok: false, refusal: 'invalid_signature' };
    if (!webhook.events.includes(request.eventType)) return { ok: false, refusal: 'event_not_subscribed' };

    let payload: unknown;
    try {
      payload = JSON.parse(request.body.toString('utf8'));
    } catch {
      return { ok: false, refusal: 'invalid_payload' };
    }
    if (!isPlainObject(payload)) return { ok: false, refusal: 'invalid_payload' };

    let delivery: IncomingWebhookDelivery;
    try {
      delivery = this.deps.repo.recordDelivery({
        webhook,
        signatureDigest: createHash('sha256').update(signature.signature.toLowerCase()).digest('hex'),
        eventType: request.eventType,
        eventId: request.eventId,
      });
    } catch (error) {
      if (error instanceof DuplicateDeliveryError) return { ok: false, refusal: 'replay' };
      throw error;
    }

    let job: ExecutionJob;
    try {
      job = this.deps.executions.enqueue({
        organizationId: webhook.organizationId,
        actorId: null,
        workspaceId: webhook.workspaceId,
        agentHash: webhook.agentHash,
        inputs: inputsFor(webhook.inputMapping, payload),
        idempotencyKey: `incoming-webhook:${delivery.id}`,
      });
    } catch (error) {
      this.deps.repo.deleteDelivery(delivery.id, webhook.organizationId);
      throw error;
    }
    this.deps.repo.attachExecutionJob(delivery.id, webhook.organizationId, job.id);
    return { ok: true, delivery: { ...delivery, executionJobId: job.id }, executionJobId: job.id };
  }

  /** Deletes deliveries older than the retention period; returns how many. */
  pruneDeliveries(now: Date = new Date()): number {
    return this.deps.repo.pruneDeliveries(new Date(now.getTime() - INCOMING_WEBHOOK_DELIVERY_RETENTION_MS).toISOString());
  }

  private async assertRunnable(organizationId: string, workspaceId: string, agentHash: string): Promise<void> {
    if (!this.deps.workspaces.findByIdInOrg(workspaceId, organizationId)) {
      throw new IncomingWebhookTargetError('workspace not found');
    }
    try {
      await this.deps.agents.get(workspaceId, agentHash);
    } catch (error) {
      if (error instanceof NotFoundError) throw new IncomingWebhookTargetError('agent not found in workspace');
      throw error;
    }
  }
}
