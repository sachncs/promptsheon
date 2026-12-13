# @promptsheon/server

Fastify 5 backend with Strands AI agents, SQLite, and SSE streaming.

## Setup

```bash
pnpm install                # installs all workspace deps from the repo root
pnpm --filter @promptsheon/shared build
pnpm --filter @promptsheon/server build
```

## Environment

| Variable | Default | Description |
|----------|---------|-------------|
| `PROMPTSHEON_PORT` | 8080 | HTTP port |
| `PROMPTSHEON_HOST` | 127.0.0.1 | HTTP host |
| `PROMPTSHEON_DB_PATH` | promptsheon.db | SQLite database path |
| `PROMPTSHEON_CAS_PATH` | .promptsheon | Content-Addressable Store path |
| `PROMPTSHEON_FRONTEND_PATH` | ./frontend/dist | Built frontend directory served on the same host |
| `PROMPTSHEON_CORS_ORIGIN` | (empty → `http://localhost:3000`) | CORS allowed origin |
| `PROMPTSHEON_AUTH` | false | Enable API key + SVID auth; production refuses to start without it |
| `PROMPTSHEON_JWT_SECRET` | (empty) | Required when `PROMPTSHEON_AUTH=true` |
| `PROMPTSHEON_VAULT_MASTER_KEY` | (empty → development key) | 32 bytes as hex or base64; wraps every vault data key. Required in production |
| `PROMPTSHEON_VAULT_PREVIOUS_MASTER_KEY` | (empty) | The master key to rotate away from (or `development`); keys under it are re-wrapped at startup |
| `PROMPTSHEON_LLM_PROVIDER` | anthropic | LLM provider: anthropic, openai, bedrock, custom |
| `PROMPTSHEON_LLM_MODEL` | claude-haiku-5-5 | Model ID; must have a verified price unless `PROMPTSHEON_ALLOW_UNPRICED_MODELS=true` |
| `PROMPTSHEON_LLM_API_KEY_ENV` | OPENAI_API_KEY | Env var name holding the API key |
| `PROMPTSHEON_LLM_MAX_RETRIES` | 5 | Max LLM retry attempts |
| `PROMPTSHEON_LLM_TIMEOUT_MS` | 120000 | LLM request timeout |
| `PROMPTSHEON_COST_PER_INVOCATION_USD` | 5 | Reject one model call estimated above this (USD) |
| `PROMPTSHEON_COST_ORG_DAILY_USD` | 100 | Rolling 24 h spend cap per organization |
| `PROMPTSHEON_COST_CAPABILITY_DAILY_USD` | 50 | Rolling 24 h spend cap per capability |
| `PROMPTSHEON_AUTO_EVAL_SAMPLE_RATE` | 0 | Fraction (0 to 1) of live traces scored by the LLM judge |
| `PROMPTSHEON_METRICS_TOKEN` | — | Bearer token (≥ 32 characters) for `GET /metrics`; unset, the route does not exist |
| `PROMPTSHEON_SELF_EVOLVE_ENABLED` | false | Allow self-evolve cycles (capabilities opt in separately) |
| `PROMPTSHEON_SELF_EVOLVE_CYCLE_BUDGET_USD` | 1 | Spend cap of one self-evolve cycle |
| `PROMPTSHEON_SELF_EVOLVE_COOLDOWN_SEC` | 900 | Default cooldown between cycles |
| `PROMPTSHEON_SELF_EVOLVE_MAX_CONCURRENT` | 3 | Max concurrent cycles |
| `PROMPTSHEON_FIPS_MODE` | false | Enforce FIPS-validated crypto for the audit chain |
| `PROMPTSHEON_ALLOW_SYSTEM_ACTOR` | (dev-only default true) | Enable `X-User-Id: api` bypass in dev/test only |

The single source of truth for these defaults is
[`src/config/env.ts`](src/config/env.ts); the README is generated
from it. Edit the env file when adding a new variable.

## Run

```bash
pnpm dev          # Fastify + tsx watch, :8080
pnpm build        # tsc → dist/
pnpm start        # node dist/index.js
```

## API

See [API.md](./API.md) for the full REST endpoint reference.
OpenAPI 3.1 is auto-emitted at `/api/openapi.json` once the
server is running.

Key endpoints:

- `GET /api/health` — Health check
- `GET /api/ready` — Readiness probe with a SQLite integrity check
- `POST /api/ideas/plan` — Plan a manifest DAG from a free-form idea
- `POST /v1/chat/completions` — OpenAI-compatible gateway
- `POST /api/executions` — Execute a capability (streams over SSE when `Accept: text/event-stream`)
- `POST /api/eval/run` — Run an evaluation
- `POST /api/capabilities/:id/self-evolve/run` — Start a self-evolve cycle (202; proposals still need approval)
- `GET /api/events/:channel` — SSE event stream

## Architecture

- `src/index.ts` — Fastify app bootstrap, wires DB, repos, agents, middleware, routes, scheduler
- `src/routes/` — route modules (REST + SSE endpoints, see `src/routes/index.ts`)
- `src/middleware/` — auth, org-context, admin and error mapping
- `src/agents/` — Strands agent subsystems: evaluation, evolution (goal evolver), compiler, planner, executor
- `src/repos/` — repository modules (better-sqlite3, prepared statements)
- `src/policy/` — Cedar policy loader + authorizer gate
- `src/scheduler/` — Polling scheduler, canary rollback and self-evolve monitors, retention sweeper
- `src/audit/` — Hash-linked append-only audit chain
- `src/sse/` — Server-Sent Events pub/sub hub
- `src/firewall/` — Prompt firewall sidecar (Fastify plugin + standalone CLI)

## Tests

```bash
pnpm test
```

`pnpm test` is offline: scripted-model tests plus replay of recorded live
runs. Live evals (`pnpm eval:live`) are manual and budget-capped; see
[`docs/TESTING-POLICY.md`](../../docs/TESTING-POLICY.md).

The server tests live in [`test/`](test/) and cover DB,
CAS, audit, settings, routes, policy, gateway, scheduler,
retention, firewall, CLI, and the agent subsystems.
