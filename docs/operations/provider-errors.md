# Provider errors and retries

Every failure that crosses the provider boundary is a `ProviderError`
(`packages/server/src/llm/provider-error.ts`) with a `kind`, the upstream
`statusCode`, an optional `retryAfterMs` and a derived `retryable` flag.

| Kind | Typical cause | Retryable |
|---|---|---|
| `rate_limited` | HTTP 429 | yes |
| `overloaded` | HTTP 529 | yes |
| `server_error` | HTTP 5xx other than the ones below | yes |
| `unsupported` | HTTP 501, 505, 506, 508, 510, 511: the server cannot serve the request (the record/replay server answers 501 for a request it has no recording of) | no |
| `network`, `timeout` | connection loss, HTTP 408, timeout | yes |
| `auth` | HTTP 401/403, bad key | no |
| `client_error` | other 4xx, malformed request | no |
| `refusal` | model declined | no |
| `truncated` | output hit `max_tokens` | no |
| `unexpected_output`, `protocol` | unusable response | no |
| `configuration`, `aborted` | missing key, cancelled | no |

## Retry behaviour

- The router retries transient kinds up to `PROMPTSHEON_LLM_MAX_RETRIES`
  (default 5) within `PROMPTSHEON_LLM_TIMEOUT_MS` (default 120000).
- Agent models call through the vendor SDKs, which resend any 5xx on their
  own. The server marks an `unsupported` response `x-should-retry: false`, so
  the SDK sends it once too. Every layer uses one rule,
  `isTransientHttpStatus`; a deterministic refusal is sent exactly once, not
  once per router attempt per job attempt.
- A durable job trusts the error's `retryable` flag. A retryable failure
  requeues the job while attempts remain (`maxAttempts`, 1 to 10) with bounded
  jittered backoff. A provider's `retry-after` is honoured, capped at a fixed
  maximum so a hostile header cannot park a job.
- A non-retryable failure fails the job at once. A spent job keeps the cost of
  the failed attempt on its trace.
- Provider and tool calls sit behind separate circuit breakers and concurrency
  gates, scoped per tenant.
- The gateway falls back to the next provider in its chain only for provider
  faults (5xx, overload, network, auth, configuration). A `client_error`,
  `refusal` or `unexpected_output` ends the attempt: another provider would
  fail the same way, and a refusal must not be retried until a model complies.
- When the provider answered and billed for a response that is then rejected
  (a refusal, a truncation, a cancellation after the reply), the error
  carries the billed usage and the executor books it on the trace and the
  cost ledger.

## Provider endpoints

Provider requests never follow redirects. A custom provider `baseUrl` sent in
a request (the playground, or `/api/bootstrap/validate-llm` and
`/api/bootstrap/llm`) is refused with `422 OUTBOUND_URL_BLOCKED` when it is
not a valid http(s) URL or when its host is, or resolves to, a private,
loopback, link-local or otherwise non-public address. The router checks
such a URL again and connects to it through a dispatcher that re-validates
the address the socket actually uses, so DNS that changes after the check
(rebinding) cannot reach a private address either; eval endpoints are called
the same way. Private addresses are allowed outside production, so a local
model server works in development.

A base URL may carry a query, such as Azure OpenAI's `?api-version=`: the API
path is added to the base's path and the query is kept, on gateway and
playground calls, connection tests and agent models alike. A base that is
not already an API root gets `/v1` added; one that ends in `/v1` (or is an
Azure deployment) is used as it is, so `https://gw.example.com/v1` never
becomes `/v1/v1/messages`.

An endpoint is Azure OpenAI when its path is `…/openai/deployments/<name>`
in any letter case (as behind API Management), or when its host ends in
`.openai.azure.com`, `.cognitiveservices.azure.com` or
`.services.ai.azure.com` and its path does not name `anthropic` or `minimax`
(Claude on AI Foundry is `…services.ai.azure.com/anthropic`). Azure wins
over a name: `anthropic-prod.openai.azure.com` is Azure OpenAI. Any other
custom endpoint speaks the Anthropic Messages protocol when its host or path
(never its query) names `anthropic` or `minimax`, and OpenAI Chat
Completions otherwise. Gateway calls, connection tests and agent models make
this decision in one place, so an agent calls a custom endpoint with the
same protocol, URL and key header as the gateway.

An OpenAI-protocol endpoint gets its API key as `Authorization: Bearer`,
except an Azure OpenAI endpoint, which gets it in the `api-key` header that
Azure documents for keys; an Anthropic-protocol custom endpoint gets it as
`x-api-key`. Microsoft Entra ID bearer tokens are not supported: they expire
within hours and the provider settings hold a static key. An agent model on
an Azure endpoint uses Chat Completions, as does an agent model on any other
OpenAI endpoint: it is what the gateway calls every OpenAI endpoint with, and
what OpenAI-compatible gateways serve where many do not serve the Responses
API.

Each provider has its own base URL, and a provider's key is only ever sent
to its own. Gateway calls, connection tests and agent models resolve it the
same way: a base given on the request (the playground, onboarding's
connection test), then the provider's configured base, then its environment
variable, then its vendor API:

| Provider | Configured base | Environment variable | Vendor API |
|---|---|---|---|
| `anthropic` | `llm.baseUrls.anthropic` | `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` |
| `openai` | `llm.baseUrls.openai` | `OPENAI_BASE_URL` | `https://api.openai.com` |
| `custom` | the `llm.customBaseUrl` setting | `LLM_BASE_URL` | none |

So an Azure base set only in `OPENAI_BASE_URL` is still recognised, a custom
gateway never receives the Anthropic or OpenAI key (whether the default
provider was switched back or one agent node overrides it), and setting both
`ANTHROPIC_BASE_URL` and `OPENAI_BASE_URL` sends each provider to its own.
Older releases kept the custom base in the `llm.baseUrl` setting; it is moved
to `llm.customBaseUrl` when the server next reads its settings, and a write to
`llm.baseUrl` is refused with 422 `SETTING_RENAMED`.

The custom provider needs its own key (`llm.credentials.customApiKey`). With
none, gateway calls and agent models both refuse the call rather than let a
provider SDK fall back to `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or a
credential profile and send the server's own key to a third-party host.

A request that names its own base URL (the playground, onboarding's
connection test) must name its own key too: the server's stored or
environment key is never sent to a caller's endpoint. The gateway refuses
such a call with a configuration error saying a caller-supplied baseUrl
needs a caller-supplied apiKey, and the playground answers 422
`VALIDATION_ERROR` with the same reason before it queues a task.

A vendor's other environment settings stay with that vendor's endpoint too.
The provider SDKs read some of them by themselves, whatever host a client
calls: the Anthropic SDK adds every header of `ANTHROPIC_CUSTOM_HEADERS`
(an `anthropic-beta` default, say), and the OpenAI SDK every header of
`OPENAI_CUSTOM_HEADERS` and the `OpenAI-Organization` and `OpenAI-Project`
headers of `OPENAI_ORG_ID` and `OPENAI_PROJECT_ID`. An agent model on the
`anthropic` or `openai` provider keeps them; one on the custom provider has
them removed, except `anthropic-version`, which names the Messages protocol
revision rather than an account. Gateway calls build their own headers and
read none of these variables.

Claude in Azure AI Foundry is reached on the `anthropic` (or custom)
provider with the resource's `…services.ai.azure.com/anthropic` base, with or
without a trailing `/v1`: either calls `/anthropic/v1/messages`, never
`/v1/v1`, and an `api-version` query is kept.

## Stop reasons

The gateway maps provider stop reasons to the OpenAI `finish_reason` on
`/v1/chat/completions`: `max_tokens` becomes `length`; `refusal` and
`content_filter` become `content_filter`; everything else is `stop`. A
truncated or refused answer is never reported as a normal completion.

See [provider outage](runbooks.md#provider-outage).
