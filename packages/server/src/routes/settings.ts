import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { LlmProviderSchema } from '@promptsheon/shared';
import type { SettingsResolver } from '../settings/resolver.js';
import { allowCallerUrl, parseBody, parseParams } from './validate.js';
import { requireAdmin } from '../middleware/admin.js';
import type { OutboundUrlPolicy } from '../security/outbound-url.js';
import { CUSTOM_BASE_URL_SETTING, RETIRED_BASE_URL_SETTING } from '../application/llm-settings-service.js';

const SetSettingSchema = z.object({
  value: z.unknown(),
});
const SettingParamsSchema = z.object({ key: z.string().trim().min(1).max(255) });

/**
 * Settings whose value the server acts on and so must have a known shape.
 * The LLM provider decides which client every model call is built with, so
 * only a provider the server can call is accepted.
 */
const TYPED_SETTING_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  'llm.provider': LlmProviderSchema,
  'llm.model': z.string().trim().min(1).max(120),
  [CUSTOM_BASE_URL_SETTING]: z.string().url(),
};

/**
 * Settings that were renamed, by old key. A write to an old key is refused
 * with the new key's name rather than stored where nothing reads it.
 */
const RENAMED_SETTINGS: Readonly<Record<string, string>> = {
  [RETIRED_BASE_URL_SETTING]: CUSTOM_BASE_URL_SETTING,
};

/** Prefix of the settings the running provider configuration is read from. */
const LLM_SETTING_PREFIX = 'llm.';

/** Optional collaborators of {@link registerSettingsRoutes}. */
export interface SettingsRouteOptions {
  /** Policy `llm.customBaseUrl` must pass; without it the value is only checked to be a URL. */
  outboundPolicy?: OutboundUrlPolicy;
  /** Called after an `llm.*` setting is saved, so the running provider configuration follows it. */
  onLlmSettingChanged?: () => Promise<void>;
}

/**
 * Registers the settings HTTP routes on the Fastify app. Serves `GET /api/settings`, `GET
 * /api/settings/:key`, `PUT /api/settings/:key`. Saving an `llm.*` setting
 * takes effect on the next model call; `llm.customBaseUrl`, which receives
 * the custom provider's key, must pass the outbound URL policy, as it does
 * when set through onboarding. A write to the retired `llm.baseUrl` is
 * refused with 422 `SETTING_RENAMED`.
 */
export function registerSettingsRoutes(app: FastifyInstance, resolver: SettingsResolver, options: SettingsRouteOptions = {}) {
  app.get('/api/settings', { preHandler: requireAdmin() }, async (_request, reply) => {
    return reply.send(await resolver.list());
  });

  app.get('/api/settings/:key', { preHandler: requireAdmin() }, async (request, reply) => {
    const parsedParams = parseParams(reply, SettingParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { key } = parsedParams.data;
    const value = await resolver.get(key);
    if (value === undefined) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Setting not found' } });
    return reply.send({ key, value });
  });

  app.put('/api/settings/:key', { preHandler: requireAdmin() }, async (request, reply) => {
    const parsedParams = parseParams(reply, SettingParamsSchema, request.params);
    if (!parsedParams.ok) return;
    const { key } = parsedParams.data;
    const renamed = RENAMED_SETTINGS[key];
    if (renamed !== undefined) {
      return reply.code(422).send({ error: { code: 'SETTING_RENAMED', message: `${key} is now ${renamed}` } });
    }
    const valueSchema = TYPED_SETTING_SCHEMAS[key];
    const parsed = parseBody(reply, valueSchema ? z.object({ value: valueSchema }) : SetSettingSchema, request.body);
    if (!parsed.ok) return;
    if (key === CUSTOM_BASE_URL_SETTING && options.outboundPolicy) {
      const url = z.string().parse(parsed.data.value);
      if (!(await allowCallerUrl(reply, url, options.outboundPolicy))) return;
    }
    await resolver.set(key, parsed.data.value);
    if (key.startsWith(LLM_SETTING_PREFIX)) await options.onLlmSettingChanged?.();
    return reply.send({ key, value: parsed.data.value });
  });
}
