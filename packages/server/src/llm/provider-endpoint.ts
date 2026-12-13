import type { LlmBaseUrls } from '@promptsheon/shared';

/**
 * What a provider base URL says about the endpoint behind it: which wire
 * protocol a custom endpoint speaks, how an OpenAI-compatible endpoint takes
 * its key, where its API resources live, and which base URL each provider's
 * calls go to. The router and the Strands model factory both decide from
 * here, so a base URL means the same thing on every call path.
 */

/** Host suffixes of Azure OpenAI and Azure AI Foundry resources. */
const AZURE_OPENAI_HOST_SUFFIXES = ['.openai.azure.com', '.cognitiveservices.azure.com', '.services.ai.azure.com'] as const;

/**
 * An Azure OpenAI deployment path, `…/openai/deployments/<name>`, as served
 * directly or through a gateway such as API Management, matched without
 * regard to case and without trailing slashes. Its API is not versioned by
 * path (the `api-version` query does that), and its model list lives under
 * the captured `/openai` root rather than under the deployment.
 */
const AZURE_DEPLOYMENT_PATH = /^(.*\/openai)\/deployments\/[^/]+$/i;

/** Custom endpoints that speak the Anthropic Messages protocol name it in their host or path. */
const ANTHROPIC_STYLE = /anthropic|minimax/i;

/** The path segment that versions an OpenAI or Anthropic API root. */
const API_VERSION_SEGMENT = '/v1';

/**
 * The kind of endpoint a base URL names:
 * - `azure-openai`: Azure OpenAI, which speaks the OpenAI protocol and takes a key in the `api-key` header;
 * - `anthropic`: an endpoint that speaks the Anthropic Messages protocol;
 * - `openai`: any other endpoint, taken to speak the OpenAI protocol with a bearer key.
 */
export type EndpointKind = 'azure-openai' | 'anthropic' | 'openai';

/** The wire protocol a provider endpoint speaks. */
export type EndpointProtocol = 'anthropic' | 'openai';

/** API resources called on a provider endpoint, relative to its versioned API root. */
export type ProviderResource = 'chat/completions' | 'messages' | 'models';

function parsed(baseUrl: string): URL | undefined {
  return URL.canParse(baseUrl) ? new URL(baseUrl) : undefined;
}

/** A URL's path without trailing slashes; the root path is the empty string. */
function trimmedPath(url: URL): string {
  return url.pathname.replace(/\/+$/, '');
}

/**
 * Classifies a base URL by its host and path; its query and fragment never
 * count (`?team=anthropic` does not make an endpoint Anthropic-style). Azure
 * wins over a name: an Azure OpenAI deployment path is Azure whatever its
 * host is called, and an Azure resource host whose name mentions Anthropic or
 * MiniMax is still Azure unless its path names one, as Claude on AI Foundry
 * (`…services.ai.azure.com/anthropic`) does. A string that is not a URL is
 * `openai`, the kind the router assumes for an unknown endpoint.
 */
export function endpointKind(baseUrl: string): EndpointKind {
  const url = parsed(baseUrl);
  if (!url) return 'openai';
  const path = trimmedPath(url);
  if (AZURE_DEPLOYMENT_PATH.test(path)) return 'azure-openai';
  if (ANTHROPIC_STYLE.test(path)) return 'anthropic';
  if (AZURE_OPENAI_HOST_SUFFIXES.some((suffix) => url.hostname.endsWith(suffix))) return 'azure-openai';
  return ANTHROPIC_STYLE.test(url.hostname) ? 'anthropic' : 'openai';
}

/**
 * The protocol a custom endpoint speaks: Anthropic Messages for an
 * Anthropic-style endpoint, OpenAI Chat Completions for every other one
 * (Azure OpenAI included). The router and the agent model factory both call
 * this, so a custom endpoint gets the same protocol on every call path.
 */
export function endpointProtocol(baseUrl: string): EndpointProtocol {
  return endpointKind(baseUrl) === 'anthropic' ? 'anthropic' : 'openai';
}

/** Whether a custom endpoint speaks the Anthropic Messages protocol; see {@link endpointKind}. */
export function isAnthropicStyleEndpoint(baseUrl: string): boolean {
  return endpointKind(baseUrl) === 'anthropic';
}

/**
 * Whether `baseUrl` is an Azure OpenAI endpoint: its path is an Azure OpenAI
 * deployment (`/openai/deployments/<name>`), or its host is an Azure OpenAI,
 * Cognitive Services or AI Foundry resource and its path is not
 * Anthropic-style; see {@link endpointKind}.
 */
export function isAzureOpenAiEndpoint(baseUrl: string): boolean {
  return endpointKind(baseUrl) === 'azure-openai';
}

/**
 * The header that carries an API key to an OpenAI-compatible endpoint:
 * `api-key` for Azure OpenAI, which documents it for keys (Bearer there is for
 * Microsoft Entra ID tokens), and `Authorization: Bearer` everywhere else.
 */
export function openAiKeyHeader(apiKey: string, baseUrl: string): Record<string, string> {
  return isAzureOpenAiEndpoint(baseUrl) ? { 'api-key': apiKey } : { Authorization: `Bearer ${apiKey}` };
}

/**
 * The versioned API root of a base URL, with its query kept and its fragment
 * dropped. The base may be a host, an API root that already ends in `/v1`, or
 * an Azure OpenAI deployment; `/v1` is added only for the first.
 */
function apiRoot(url: URL): URL {
  const root = new URL(url.href);
  const path = trimmedPath(root);
  root.pathname = AZURE_DEPLOYMENT_PATH.test(path) || path.endsWith(API_VERSION_SEGMENT) ? path : `${path}${API_VERSION_SEGMENT}`;
  root.hash = '';
  return root;
}

/**
 * The URL of `resource` under a provider base URL: the resource is appended
 * to the versioned API root (see {@link apiRoot}), so a query on the base
 * (Azure's `api-version`) is kept where it belongs instead of swallowing the
 * path; a fragment is never sent. An Azure deployment's model list is under
 * its `/openai` root.
 *
 * @throws Error when `baseUrl` is not a URL.
 */
export function providerResourceUrl(baseUrl: string, resource: ProviderResource): string {
  const url = parsed(baseUrl);
  if (!url) throw new Error('baseUrl is not a valid URL');
  const root = apiRoot(url);
  const azureRoot = AZURE_DEPLOYMENT_PATH.exec(root.pathname)?.[1];
  root.pathname = resource === 'models' && azureRoot !== undefined ? `${azureRoot}/models` : `${root.pathname}/${resource}`;
  return root.href;
}

/** A base URL split the way the Anthropic and OpenAI SDKs take it. */
export interface SdkEndpoint {
  /** The base URL without its query or fragment; the SDK appends its resource path to it. */
  baseURL: string;
  /** The base URL's query parameters, which the SDK adds to every request; absent when there are none. */
  defaultQuery?: Record<string, string>;
}

/**
 * Splits a base URL for the SDK of `protocol`, so the SDK calls the same URL
 * the router would ({@link providerResourceUrl}). The OpenAI SDK appends its
 * resource to the versioned API root; the Anthropic SDK adds `/v1` itself, so
 * it gets the root without it, and a base already ending in `/v1` never
 * becomes `/v1/v1/messages`. The SDKs append their path to `baseURL` as a
 * string, so a query left on it (Azure's `?api-version=`) would swallow the
 * path; it goes in `defaultQuery` instead. A fragment is never sent. When a
 * query names a parameter twice, the last value wins, as `defaultQuery` holds
 * one value per name.
 *
 * @throws Error when `baseUrl` is not a URL.
 */
export function sdkEndpoint(baseUrl: string, protocol: EndpointProtocol): SdkEndpoint {
  const url = parsed(baseUrl);
  if (!url) throw new Error('baseUrl is not a valid URL');
  const root = apiRoot(url);
  const defaultQuery = Object.fromEntries(root.searchParams);
  root.search = '';
  if (protocol === 'anthropic' && root.pathname.endsWith(API_VERSION_SEGMENT)) {
    root.pathname = root.pathname.slice(0, -API_VERSION_SEGMENT.length);
  }
  const baseURL = root.href.replace(/\/+$/, '');
  return Object.keys(defaultQuery).length > 0 ? { baseURL, defaultQuery } : { baseURL };
}

/** A provider reached over HTTP at a base URL. */
export type HttpProvider = keyof LlmBaseUrls;

/** A provider with a vendor API to fall back to when no endpoint is configured. */
export type VendorProvider = Exclude<HttpProvider, 'custom'>;

/** Each vendor's own API, used when no endpoint of that provider is configured. */
export const VENDOR_API_BASES: Readonly<Record<VendorProvider, string>> = {
  anthropic: 'https://api.anthropic.com',
  openai: 'https://api.openai.com',
};

/**
 * The environment variable naming each provider's endpoint: the provider
 * SDKs' own for Anthropic and OpenAI, and `LLM_BASE_URL` for the custom
 * provider, which no SDK reads.
 */
export const PROVIDER_BASE_URL_ENV: Readonly<Record<HttpProvider, string>> = {
  anthropic: 'ANTHROPIC_BASE_URL',
  openai: 'OPENAI_BASE_URL',
  custom: 'LLM_BASE_URL',
};

/** Where a call may take its base URL from, besides the environment. */
export interface BaseUrlSources {
  /** A base URL given for this one call (a playground or onboarding request), where the caller may give one. */
  override?: string | undefined;
  /** The configured base URL of every provider; only the called provider's own is read. */
  configured?: LlmBaseUrls | undefined;
}

/**
 * The base URL a call to `provider` goes to, the same on every call path
 * (the router, its connection test and agent models): the call's own
 * override, then the provider's configured base, then its environment
 * variable ({@link PROVIDER_BASE_URL_ENV}), then its vendor API. An empty
 * value counts as unset. Only `provider`'s own entries are ever read, so a
 * provider's key never goes to another provider's endpoint, such as the
 * Anthropic key to a custom gateway. The environment is read per call, like
 * the SDKs read it.
 *
 * @returns the base URL; for the custom provider, which has no vendor API,
 *   undefined when none is set.
 */
export function providerBaseUrl(provider: VendorProvider, sources?: BaseUrlSources): string;
export function providerBaseUrl(provider: HttpProvider, sources?: BaseUrlSources): string | undefined;
export function providerBaseUrl(provider: HttpProvider, sources: BaseUrlSources = {}): string | undefined {
  const chosen = sources.override || sources.configured?.[provider] || process.env[PROVIDER_BASE_URL_ENV[provider]];
  if (chosen) return chosen;
  return provider === 'custom' ? undefined : VENDOR_API_BASES[provider];
}
