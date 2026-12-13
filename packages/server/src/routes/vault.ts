import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AuditChain } from '../audit/chain.js';
import { parseBody, parseParams, parseQuery } from './validate.js';
import type { VaultKeyringEntry, VaultRepo, Kms } from '../repos/vault.js';
import type { OrgExportService } from '../repos/vault-extras.js';
import type { CostRollupRepo } from '../repos/vault-extras.js';
import type { SearchRepo } from '../repos/search.js';
import { assertOrgScope, organizationIdOf, requireOrganizationId } from '../middleware/org-context.js';
import { adminOnly, operatorOnlyError, platformOperatorCheck, type OperatorOrganization } from '../middleware/admin.js';
import type { Repos } from '../repos/factory.js';

const VaultSetSchema = z.object({
  organizationId: z.string(),
  name: z.string().min(1).max(120).regex(/^[A-Za-z0-9._\-/]+$/),
  value: z.string().min(1),
});

const CostQuerySchema = z.object({
  organizationId: z.string(),
  days: z.coerce.number().int().min(1).max(365).optional(),
});

const SecretsQuerySchema = z.object({
  organizationId: z.string().min(1).max(200),
});

const SearchQuerySchema = z.object({
  q: z.string().max(500).optional(),
  type: z.string().min(1).max(80).optional(),
});

const RollupIngestSchema = z.object({
  capabilityId: z.string(),
  input: z.number().int().min(0).optional(),
  output: z.number().int().min(0).optional(),
  costMicros: z.number().int().min(0).optional(),
  executions: z.number().int().min(0).optional(),
});

const RotateKeySchema = z.object({
  label: z.string().min(1).max(120),
  reencrypt: z.boolean().optional(),
});

const OrganizationParamsSchema = z.object({
  id: z.string().trim().min(1).max(255),
});

/** Collaborators injected into the vault route registration. */
export interface VaultRouteDeps {
  vaultRepo: VaultRepo;
  orgExportService: OrgExportService;
  costRollupRepo: CostRollupRepo;
  searchRepo: SearchRepo;
  kms: Kms;
  /** Records every vault write, key rotation, organization export and purge request in the same transaction as the change. */
  auditChain: AuditChain;
  adminOnly: (request: FastifyRequest) => boolean;
  /**
   * Whether the caller operates the platform. The vault keyring is shared by
   * every organization, so reading it and rotating its key are for platform
   * operators, never for one organization's admin.
   */
  platformOperator: (request: FastifyRequest) => boolean;
  /** Directory organization export files are written to, on the server's data volume. */
  exportDirectory: string;
}

/**
 * Builds the vault route dependencies the server registers: the organization's
 * admins guard secrets, exports and purges, and only an admin of the
 * operator organization reads the keyring or rotates its key. Organization
 * exports are written to `exportDirectory`.
 */
export function buildVaultRouteDeps(
  repos: Pick<Repos, 'vault' | 'orgExport' | 'costRollup' | 'search' | 'membership'>,
  auditChain: AuditChain,
  operatorOrganization: OperatorOrganization,
  exportDirectory: string,
): VaultRouteDeps {
  return {
    vaultRepo: repos.vault,
    orgExportService: repos.orgExport,
    costRollupRepo: repos.costRollup,
    searchRepo: repos.search,
    kms: repos.vault.kms,
    auditChain,
    adminOnly,
    platformOperator: platformOperatorCheck(operatorOrganization, (orgId, userId) => repos.membership.findOrgRole(orgId, userId)),
    exportDirectory,
  };
}

/** Refuses a caller who does not operate the platform with 403 `OPERATOR_ONLY`; returns whether it did not. */
function assertPlatformOperator(deps: VaultRouteDeps, request: FastifyRequest, reply: FastifyReply): boolean {
  if (deps.platformOperator(request)) return true;
  void reply.code(403).send(operatorOnlyError('The vault keyring'));
  return false;
}

/** The audit field filing an entry under `organizationId`, or none when the caller has no organization. */
function withOrganization(organizationId: string | null | undefined): { organizationId?: string } {
  return organizationId ? { organizationId } : {};
}

function actorOf(request: FastifyRequest): string {
  return request.userId ?? 'system';
}

function publicKeyringEntry(entry: VaultKeyringEntry): Omit<VaultKeyringEntry, 'ciphertext'> {
  const { ciphertext: _ciphertext, ...metadata } = entry;
  return metadata;
}

function escapeFts(s: string): string {
  return s.replace(/[\u0000-\u001f]/g, ' ').split(/\s+/).filter(Boolean).map((w) => `${w}*`).join(' ');
}

/**
 * Registers the vault HTTP routes on the Fastify app. Serves `GET /api/vault/secrets`, `POST
 * /api/vault/secrets`, `GET /api/vault/keys`, `POST /api/vault/keys/rotate` and 5 more.
 */
export function registerVaultRoutes(app: FastifyInstance, deps: VaultRouteDeps): void {
  // Vault
  app.get('/api/vault/secrets', async (request, reply) => {
    // Names and fingerprints are an inventory of what the organization holds; only its admins see it.
    if (!deps.adminOnly(request)) {
      return reply.code(403).send({ error: { code: 'FORBIDDEN', message: 'admin only' } });
    }
    const parsed = parseQuery(reply, SecretsQuerySchema, request.query);
    if (!parsed.ok) return;
    const { organizationId } = parsed.data;
    if (!assertOrgScope(request, organizationId, reply)) return;
    return reply.send(deps.vaultRepo.list(organizationId));
  });

  app.post('/api/vault/secrets', async (request, reply) => {
    if (!deps.adminOnly(request)) {
      return reply.code(403).send({ error: { code: 'FORBIDDEN', message: 'admin only' } });
    }
    const parsed = parseBody(reply, VaultSetSchema, request.body);
    if (!parsed.ok) return;
    if (!assertOrgScope(request, parsed.data.organizationId, reply)) return;
    const { organizationId, name, value } = parsed.data;
    // The secret and its audit entry commit together; the entry names the secret, never its value.
    const created = deps.auditChain.recordChange(
      () => deps.vaultRepo.set(organizationId, name, value, actorOf(request)),
      (secret) => ({
        userId: actorOf(request),
        action: 'vault.secret_set',
        resource: 'vault_secret',
        details: JSON.stringify({ organizationId, secretId: secret.id, name, fingerprint: secret.fingerprint }),
        resourceKind: 'vault_secret',
        resourceId: secret.id,
        organizationId,
      }),
    );
    return reply.code(201).send(created);
  });

  // Keyring
  app.get('/api/vault/keys', async (request, reply) => {
    if (!assertPlatformOperator(deps, request, reply)) return;
    return reply.send(deps.vaultRepo.listKeyring().map(publicKeyringEntry));
  });

  app.post('/api/vault/keys/rotate', async (request, reply) => {
    if (!assertPlatformOperator(deps, request, reply)) return;
    const parsed = parseBody(reply, RotateKeySchema, request.body);
    if (!parsed.ok) return;
    const { label } = parsed.data;
    // The new key, the re-encrypted secrets and the audit entry commit together, so a refused
    // rotation leaves every secret on the key in force and its retry moves them all. The entry
    // says the rotation spans the platform and which organization's operator ran it.
    const rotation = deps.auditChain.recordChange(
      () => deps.vaultRepo.rotateActiveKey(label, parsed.data.reencrypt !== false),
      (rotated) => rotated
        ? {
          userId: actorOf(request),
          action: 'vault.key_rotate',
          resource: 'vault_key',
          details: JSON.stringify({
            scope: 'platform',
            operatorOrganizationId: organizationIdOf(request),
            label,
            retiredFingerprint: rotated.retiredFingerprint,
            fingerprint: rotated.key.fingerprint,
            reencrypted: rotated.reencrypted,
            organizations: rotated.organizations,
          }),
          resourceKind: 'vault_key',
          resourceId: rotated.key.fingerprint,
          ...withOrganization(organizationIdOf(request)),
        }
        : null,
    );
    if (!rotation) {
      return reply.code(500).send({ error: { code: 'NO_ACTIVE_KEY', message: 'no active encryption key' } });
    }
    return reply.send({ key: publicKeyringEntry(rotation.key), reencrypted: rotation.reencrypted, organizations: rotation.organizations });
  });

  // Export + purge
  app.post('/api/orgs/:id/export', async (request, reply) => {
    if (!deps.adminOnly(request)) {
      return reply.code(403).send({ error: { code: 'FORBIDDEN', message: 'admin only' } });
    }
    const parsedParams = parseParams(reply, OrganizationParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (!assertOrgScope(request, id, reply)) return;
    // The export's record and its audit entry commit together; a refused entry removes the file.
    // The entry names who exported which organization, the file's digest and its row counts,
    // never its contents.
    const exp = await deps.orgExportService.exportAll(id, actorOf(request), deps.exportDirectory, (save, record) => {
      deps.auditChain.recordChange(save, () => ({
        userId: actorOf(request),
        action: 'org.export',
        resource: 'org_export',
        details: JSON.stringify({ organizationId: id, exportId: record.id, sha256: record.sha256, rowCount: record.rowCount }),
        resourceKind: 'org_export',
        resourceId: record.id,
        organizationId: id,
      }));
    });
    return reply.code(202).send(exp);
  });

  app.post('/api/orgs/:id/purge', async (request, reply) => {
    if (!deps.adminOnly(request)) {
      return reply.code(403).send({ error: { code: 'FORBIDDEN', message: 'admin only' } });
    }
    const parsedParams = parseParams(reply, OrganizationParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (!assertOrgScope(request, id, reply)) return;
    // The purge request is an entry on the hash chain like any other, so verifying the chain still passes.
    const purgeId = randomUUID();
    const entry = deps.auditChain.append({
      userId: actorOf(request),
      action: 'org.purge.queued',
      resource: `org/${id}`,
      details: JSON.stringify({ purgeId }),
      resourceKind: 'org',
      resourceId: id,
      organizationId: id,
    });
    return reply.send({ purgeId, queuedAt: entry.timestamp });
  });

  // Cost / analytics
  app.post('/api/analytics/rollups', async (request, reply) => {
    const organizationId = organizationIdOf(request);
    if (!organizationId) {
      return reply.code(401).send({ error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' } });
    }
    const parsed = parseBody(reply, RollupIngestSchema, request.body);
    if (!parsed.ok) return;
    if (!deps.costRollupRepo.capabilityBelongsToOrg(parsed.data.capabilityId, organizationId)) {
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'capability not found' } });
    }
    const today = new Date().toISOString().slice(0, 10);
    deps.costRollupRepo.record(
      parsed.data.capabilityId,
      today,
      parsed.data.input ?? 0,
      parsed.data.output ?? 0,
      parsed.data.costMicros ?? 0,
      parsed.data.executions ?? 0,
    );
    return reply.code(204).send();
  });

  app.get('/api/analytics/cost', async (request, reply) => {
    const parsed = parseQuery(reply, CostQuerySchema, request.query);
    if (!parsed.ok) return;
    if (!assertOrgScope(request, parsed.data.organizationId, reply)) return;
    return reply.send(deps.costRollupRepo.rollupsForOrg(parsed.data.organizationId, parsed.data.days ?? 30));
  });

  // Search (FTS5)
  app.get('/api/search', async (request, reply) => {
    // The index holds every organization's rows; with no organization there is nothing to search.
    const organizationId = requireOrganizationId(request, reply);
    if (!organizationId) return;
    const parsed = parseQuery(reply, SearchQuerySchema, request.query);
    if (!parsed.ok) return;
    const { q, type } = parsed.data;
    if (!q || q.length < 2) return reply.send([]);
    return reply.send(deps.searchRepo.search(organizationId, escapeFts(q), type));
  });
}
