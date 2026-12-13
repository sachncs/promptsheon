import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { parseBody, parseParams } from './validate.js';
import type { OrgSettingsRepo } from '../repos/org-settings.js';
import type { VaultRepo } from '../repos/vault.js';
import { assertOrgScope } from '../middleware/org-context.js';
import type { AuditChain } from '../audit/chain.js';

const SettingsSchema = z.object({
  residency: z.enum(['local', 'us', 'eu', 'ap', 'sa', 'me', 'af']).optional(),
  encryptionAtRest: z.boolean().optional(),
  kmsProvider: z.enum(['local', 'aws-sm', 'hashicorp-vault', 'doppler']).optional(),
});

/** The only key provider that ships; see `LocalKms` in `repos/vault.ts`. */
const AVAILABLE_KMS_PROVIDER = 'local';

/** The settings a PATCH may change, in the order an audit entry lists them. */
const SETTING_KEYS = ['residency', 'encryptionAtRest', 'kmsProvider'] as const satisfies ReadonlyArray<keyof z.infer<typeof SettingsSchema>>;

const OrganizationParamsSchema = z.object({
  id: z.string().trim().min(1).max(255),
});

/** Collaborators injected into the org settings route registration. */
export interface OrgSettingsRouteDeps {
  orgSettingsRepo: OrgSettingsRepo;
  vaultRepo: VaultRepo;
  adminOnly: (request: FastifyRequest) => boolean;
  /** Records each settings change; the change and its entry commit together. */
  auditChain: AuditChain;
}

/**
 * Registers the org settings HTTP routes on the Fastify app. Serves `GET /api/orgs/:id/settings`,
 * `PATCH /api/orgs/:id/settings`.
 */
export function registerOrgSettingsRoutes(
  app: FastifyInstance,
  deps: OrgSettingsRouteDeps,
): void {
  app.get('/api/orgs/:id/settings', async (request, reply) => {
    const parsedParams = parseParams(reply, OrganizationParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (!assertOrgScope(request, id, reply)) return;
    const settings = deps.orgSettingsRepo.get(id);
    if (!settings) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'org not found' } });
    return reply.send(settings);
  });

  app.patch('/api/orgs/:id/settings', async (request, reply) => {
    const parsedParams = parseParams(reply, OrganizationParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { id } = parsedParams.data;
    if (!assertOrgScope(request, id, reply)) return;
    if (!deps.adminOnly(request)) {
      return reply.code(403).send({ error: { code: 'FORBIDDEN', message: 'admin only' } });
    }
    const parsed = parseBody(reply, SettingsSchema, request.body);
    if (!parsed.ok) return;
    // The vault always encrypts with the local key ring; no external KMS adapter ships, so
    // accepting another provider, or turning encryption off, would record a protection that
    // does not exist.
    if (parsed.data.kmsProvider !== undefined && parsed.data.kmsProvider !== AVAILABLE_KMS_PROVIDER) {
      return reply.code(422).send({
        error: { code: 'KMS_PROVIDER_UNAVAILABLE', message: `only the '${AVAILABLE_KMS_PROVIDER}' key provider is available; no ${parsed.data.kmsProvider} adapter is installed` },
      });
    }
    if (parsed.data.encryptionAtRest === false) {
      return reply.code(422).send({
        error: { code: 'ENCRYPTION_ALWAYS_ON', message: 'vault secrets are always encrypted at rest; this cannot be turned off' },
      });
    }
    // The settings and their audit entry commit together, so a refused PATCH changes nothing
    // unaudited. The entry names the keys that changed with their old and new values, all of them
    // enumerations or flags; no secret is ever an organization setting.
    const outcome = deps.auditChain.recordChange(
      () => {
        const before = deps.orgSettingsRepo.get(id);
        const after = before ? deps.orgSettingsRepo.update(id, parsed.data) : null;
        return before && after ? { before, after } : null;
      },
      (change) => {
        if (!change) return null;
        const changed = SETTING_KEYS.filter((key) => change.before[key] !== change.after[key]);
        if (changed.length === 0) return null;
        const details = {
          changed,
          from: Object.fromEntries(changed.map((key) => [key, change.before[key]])),
          to: Object.fromEntries(changed.map((key) => [key, change.after[key]])),
        };
        return {
          userId: request.userId ?? 'system',
          action: 'org.settings_update',
          resource: 'organization',
          details: JSON.stringify(details),
          resourceKind: 'organization',
          resourceId: id,
          organizationId: id,
        };
      },
    );
    if (!outcome) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'org not found' } });
    return reply.send(outcome.after);
  });
}
