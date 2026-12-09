# Provider errors and retries

Every failure that crosses the provider boundary is a `ProviderError`
(`packages/server/src/llm/provider-error.ts`) with a `kind`, the upstream
`statusCode`, an optional `retryAfterMs` and a derived `retryable` flag.

| Kind | Typical cause | Retryable |
|---|---|---|
| `rate_limited` | HTTP 429 | yes |
| `overloaded` | HTTP 529 | yes |
| `server_error` | HTTP 5xx | yes |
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
- A durable job trusts the error's `retryable` flag. A retryable failure
  requeues the job while attempts remain (`maxAttempts`, 1 to 10) with bounded
  jittered backoff. A provider's `retry-after` is honoured, capped at a fixed
  maximum so a hostile header cannot park a job.
- A non-retryable failure fails the job at once. A spent job keeps the cost of
  the failed attempt on its trace.
- Provider and tool calls sit behind separate circuit breakers and concurrency
  gates, scoped per tenant.

## Stop reasons

The gateway maps provider stop reasons to the OpenAI `finish_reason` on
`/v1/chat/completions`: `max_tokens` becomes `length`; `refusal` and
`content_filter` become `content_filter`; everything else is `stop`. A
truncated or refused answer is never reported as a normal completion.

See [provider outage](runbooks.md#provider-outage).
