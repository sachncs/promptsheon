# OpenAI wire-format protocol fixtures

These files are **protocol fixtures**, not model output and not a simulated
model. Each one is a minimal, byte-exact payload in the documented OpenAI
Chat Completions wire format
(<https://platform.openai.com/docs/api-reference/chat>), written by hand from
that reference. No OpenAI model was called to produce them, and none is ever
called by the tests that read them: the project has no OpenAI budget.

`test/helpers/openai-wire.ts` serves them from a local HTTP server bound to
`127.0.0.1`, so the server's OpenAI-compatible upstream client (the `openai`
and OpenAI-style `custom` providers in `src/llm/router.ts`) is exercised at the
transport level: the request it sends, how it parses buffered and streamed
answers, how it maps provider errors, and how it honours the outbound URL
policy, timeouts and cancellation. What a model would *say* is irrelevant to
these tests; every text field says so.

| File | Served as | What it pins |
| --- | --- | --- |
| `chat-completion.json` | 200 `application/json` | Buffered answer, `finish_reason: stop`, usage with `prompt_tokens_details.cached_tokens` |
| `chat-completion-length.json` | 200 `application/json` | `finish_reason: length` (truncated answer) |
| `chat-completion-tool-calls.json` | 200 `application/json` | `finish_reason: tool_calls` with `content: null`, which a plain-text call must refuse |
| `chat-completion-stream.sse` | 200 `text/event-stream` | Role chunk, content deltas, `finish_reason` chunk, the `include_usage` chunk with empty `choices`, then `data: [DONE]` |
| `chat-completion-stream-truncated.sse` | 200 `text/event-stream` | A body that ends with neither `finish_reason` nor `[DONE]` |
| `chat-completion-stream-error.sse` | 200 `text/event-stream` | An `error` object sent mid-stream after the first delta |
| `error-401.json` | 401 | `invalid_api_key` error body |
| `error-404.json` | 404 | `model_not_found` error body |
| `error-429.json` | 429 | `rate_limit_exceeded` error body (served with `retry-after`) |
| `models.json` | 200 | `GET /v1/models` list, used by the provider probe |

Keep them minimal. Change one only when the documented wire format changes,
and cite the reference section in the change.
