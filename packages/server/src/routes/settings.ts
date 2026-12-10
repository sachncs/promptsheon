import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { LlmProviderSchema } from '@promptsheon/shared';
import type { SettingsResolver } from '../settings/resolver.js';
import { parseBody, parseParams } from './validate.js';
import { requireAdmin } from '../middleware/admin.js';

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
};

/**
 * Registers the settings HTTP routes on the Fastify app. Serves `GET /api/settings`, `GET
 * /api/settings/:key`, `PUT /api/settings/:key`.
 */
export function registerSettingsRoutes(app: FastifyInstance, resolver: SettingsResolver) {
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
    const valueSchema = TYPED_SETTING_SCHEMAS[key];
    const parsed = parseBody(reply, valueSchema ? z.object({ value: valueSchema }) : SetSettingSchema, request.body);
    if (!parsed.ok) return;
    await resolver.set(key, parsed.data.value);
    return reply.send({ key, value: parsed.data.value });
  });
}
