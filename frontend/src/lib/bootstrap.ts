import { z } from 'zod';
import { client } from './api';
import type { Session } from './session';
import type { LlmProvider } from '@promptsheon/shared/config';
import { ConnectionTestResultSchema, ProviderStatusSchema, type ConnectionTestResult, type ProviderStatus } from './provider-status';

const BootstrapStatusSchema = z.object({
  needsAdmin: z.boolean(),
  needsLlm: z.boolean(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  adminEmail: z.string().nullable(),
  authEnabled: z.boolean(),
});

export type BootstrapStatus = z.infer<typeof BootstrapStatusSchema>;

const CreateAdminResponseSchema = z.object({
  apiKey: z.string().min(1).optional(),
  user: z.object({
    id: z.string(),
    email: z.string(),
    name: z.string(),
    role: z.string(),
  }),
  org: z.object({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
  }),
});

export type CreateAdminResponse = z.infer<typeof CreateAdminResponseSchema>;

const LlmProbeResponseSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number(),
  model: z.string(),
});

export type LlmProbeResponse = z.infer<typeof LlmProbeResponseSchema>;

const SaveLlmResponseSchema = z.object({ ok: z.literal(true) });

export const bootstrapApi = {
  status: async (): Promise<BootstrapStatus> => {
    const { data } = await client.get('/bootstrap/status');
    return BootstrapStatusSchema.parse(data);
  },
  admin: async (): Promise<CreateAdminResponse> => {
    const { data } = await client.get('/bootstrap/admin');
    return CreateAdminResponseSchema.parse(data);
  },
  createAdmin: async (input: {
    adminName: string;
    adminEmail: string;
    orgName: string;
    orgSlug?: string | undefined;
  }): Promise<CreateAdminResponse> => {
    const { data } = await client.post('/bootstrap/admin', input);
    return CreateAdminResponseSchema.parse(data);
  },
  validateLlm: async (input: {
    provider: LlmProvider;
    apiKey?: string | undefined;
    bedrock?: { region: string; accessKeyId: string; secretAccessKey: string } | undefined;
    model: string;
    baseUrl?: string | undefined;
  }): Promise<LlmProbeResponse> => {
    const { data } = await client.post('/bootstrap/validate-llm', input);
    return LlmProbeResponseSchema.parse(data);
  },
  saveLlm: async (input: {
    provider: LlmProvider;
    model: string;
    apiKey?: string | undefined;
    bedrock?: { region: string; accessKeyId: string; secretAccessKey: string } | undefined;
    baseUrl?: string | undefined;
  }): Promise<{ ok: true }> => {
    const { data } = await client.post('/bootstrap/llm', input);
    return SaveLlmResponseSchema.parse(data);
  },
};

/**
 * The install's model provider once onboarded, for platform operators: its
 * status, and a connection test that makes one minimal, billed model call.
 * A key is replaced with {@link bootstrapApi.validateLlm} and {@link bootstrapApi.saveLlm}.
 */
export const providerApi = {
  status: async (): Promise<ProviderStatus> => {
    const { data } = await client.get('/provider/status');
    return ProviderStatusSchema.parse(data);
  },
  test: async (): Promise<ConnectionTestResult> => {
    const { data } = await client.post('/provider/test');
    return ConnectionTestResultSchema.parse(data);
  },
};

export function toSession(input: CreateAdminResponse, provider: string | null): Session {
  return {
    userId: input.user.id,
    userName: input.user.name,
    userEmail: input.user.email,
    orgId: input.org.id,
    orgName: input.org.name,
    provider,
    completedAt: new Date().toISOString(),
  };
}
