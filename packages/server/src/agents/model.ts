import { BedrockModel, type Model, type BaseModelConfig } from '@strands-agents/sdk';
import { AnthropicModel } from '@strands-agents/sdk/models/anthropic';
import { OpenAIModel } from '@strands-agents/sdk/models/openai';
import type { AppConfig } from '@promptsheon/shared';
import { SimulatedModel } from './simulated-model.js';

/** Per-node override of the configured default provider and model. */
export interface ModelPolicyOverride {
  provider: string;
  modelId: string;
}

/** Raised when a manifest or config names a provider this server cannot build. */
export class UnsupportedProviderError extends Error {
  constructor(public readonly provider: string) {
    super(`unsupported LLM provider: ${provider}`);
    this.name = 'UnsupportedProviderError';
  }
}

/**
 * Builds the Strands model for a provider.
 *
 * Provider SDKs are imported statically so a missing dependency fails at
 * boot rather than silently routing traffic to a different provider. An
 * unknown provider throws {@link UnsupportedProviderError} instead of
 * falling back to Bedrock.
 */
export function createModel(config: AppConfig, override?: ModelPolicyOverride): Model<BaseModelConfig> {
  const provider = override?.provider ?? config.llm.defaultProvider;
  const modelId = override?.modelId ?? config.llm.defaultModel;
  const baseUrl = config.llm.baseUrl;
  const credentials = config.llm.credentials;

  switch (provider) {
    case 'simulated':
      return new SimulatedModel(modelId);
    case 'openai':
      return new OpenAIModel({
        modelId,
        ...(credentials?.openaiApiKey ? { apiKey: credentials.openaiApiKey } : {}),
        ...(baseUrl ? { clientConfig: { baseURL: baseUrl } } : {}),
      });
    case 'anthropic':
      return new AnthropicModel({
        modelId,
        ...(credentials?.anthropicApiKey ? { apiKey: credentials.anthropicApiKey } : {}),
        ...(baseUrl ? { clientConfig: { baseURL: baseUrl } } : {}),
      });
    case 'custom':
      // Most provider-agnostic gateways (LiteLLM, MiniMax) expose an
      // Anthropic-compatible surface, so custom endpoints speak that protocol.
      if (!baseUrl) throw new Error("provider 'custom' requires llm.baseUrl");
      return new AnthropicModel({
        modelId,
        ...(credentials?.customApiKey ? { apiKey: credentials.customApiKey } : {}),
        clientConfig: { baseURL: baseUrl },
      });
    case 'bedrock':
      return new BedrockModel({
        modelId,
        ...(credentials?.bedrock
          ? {
              region: credentials.bedrock.region,
              clientConfig: {
                region: credentials.bedrock.region,
                credentials: {
                  accessKeyId: credentials.bedrock.accessKeyId,
                  secretAccessKey: credentials.bedrock.secretAccessKey,
                },
              },
            }
          : {}),
      });
    default:
      throw new UnsupportedProviderError(provider);
  }
}
