/**
 * What a provider base URL says about the endpoint behind it: which wire
 * protocol a custom endpoint speaks, how an OpenAI-compatible endpoint takes
 * its key, and how to hand the URL to a provider SDK that appends its own
 * paths. The router and the Strands model factory both decide from here, so a
 * base URL means the same thing on every call path.
 */

/** Host suffixes of Azure OpenAI and Azure AI Foundry resources. */
const AZURE_OPENAI_HOST_SUFFIXES = ['.openai.azure.com', '.cognitiveservices.azure.com', '.services.ai.azure.com'] as const;

/** An Azure OpenAI deployment path, as served directly or through a gateway such as API Management. */
const AZURE_DEPLOYMENT_SEGMENT = /\/openai\/deployments\/[^/]+/i;

/** Custom endpoints that speak the Anthropic Messages protocol name it in their host or path. */
const ANTHROPIC_STYLE = /anthropic|minimax/i;

function parsed(baseUrl: string): URL | undefined {
  return URL.canParse(baseUrl) ? new URL(baseUrl) : undefined;
}

/**
 * Whether a custom endpoint speaks the Anthropic Messages protocol, judged by
 * its host and path only: a query or fragment that happens to mention
 * Anthropic (`?team=anthropic`) does not change the protocol. A string that
 * is not a URL is not one.
 */
export function isAnthropicStyleEndpoint(baseUrl: string): boolean {
  const url = parsed(baseUrl);
  return url !== undefined && ANTHROPIC_STYLE.test(`${url.hostname}${url.pathname}`);
}

/**
 * Whether `baseUrl` is an Azure OpenAI endpoint: its host is an Azure OpenAI,
 * Cognitive Services or AI Foundry resource, or its path is an Azure OpenAI
 * deployment (`/openai/deployments/<name>`). Such an endpoint speaks the
 * OpenAI protocol and takes an API key in the `api-key` header. An
 * Anthropic-style path on an Azure host (Foundry's `/anthropic`) is not one,
 * and neither is a string that is not a URL.
 */
export function isAzureOpenAiEndpoint(baseUrl: string): boolean {
  const url = parsed(baseUrl);
  if (!url || isAnthropicStyleEndpoint(baseUrl)) return false;
  return AZURE_OPENAI_HOST_SUFFIXES.some((suffix) => url.hostname.endsWith(suffix))
    || AZURE_DEPLOYMENT_SEGMENT.test(url.pathname);
}

/**
 * The header that carries an API key to an OpenAI-compatible endpoint:
 * `api-key` for Azure OpenAI, which documents it for keys (Bearer there is for
 * Microsoft Entra ID tokens), and `Authorization: Bearer` everywhere else.
 */
export function openAiKeyHeader(apiKey: string, baseUrl: string): Record<string, string> {
  return isAzureOpenAiEndpoint(baseUrl) ? { 'api-key': apiKey } : { Authorization: `Bearer ${apiKey}` };
}

/** A base URL split the way the Anthropic and OpenAI SDKs take it. */
export interface SdkEndpoint {
  /** The base URL without its query or fragment; the SDK appends its resource path to it. */
  baseURL: string;
  /** The base URL's query parameters, which the SDK adds to every request; absent when there are none. */
  defaultQuery?: Record<string, string>;
}

/**
 * Splits a base URL for an SDK client. The SDKs append their resource path to
 * `baseURL` as a string, so a query left on it (Azure's `?api-version=`)
 * would swallow the path; it goes in `defaultQuery` instead. A fragment is
 * never sent. A base without a query or fragment is returned as given. When a
 * query names a parameter twice, the last value wins, as `defaultQuery` holds
 * one value per name.
 *
 * @throws Error when `baseUrl` is not a URL.
 */
export function sdkEndpoint(baseUrl: string): SdkEndpoint {
  const url = parsed(baseUrl);
  if (!url) throw new Error('llm.baseUrl is not a valid URL');
  if (!baseUrl.includes('?') && !baseUrl.includes('#')) return { baseURL: baseUrl };
  const defaultQuery = Object.fromEntries(url.searchParams);
  url.search = '';
  url.hash = '';
  return Object.keys(defaultQuery).length > 0 ? { baseURL: url.href, defaultQuery } : { baseURL: url.href };
}
