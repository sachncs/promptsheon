# Cost control

Every model call is priced and admitted against spend caps before it is sent.

## Pricing

`packages/server/src/llm/pricing.ts` is the only price table. `computeCostUsd`
converts token usage to USD for the router, gateway, executor and metrics.
`claude-haiku-5-5` costs $0.10 per million input tokens and $0.50 per million
output tokens for prompts up to 100k tokens (a higher tier applies above that).
The `promptsheon-simulator` model is free. A model with no verified price
returns `undefined`; the caps treat that as a failure, never as zero. Because
the caps are always on, the router and executor refuse every call to an
unpriced model unless `PROMPTSHEON_ALLOW_UNPRICED_MODELS=true`, which counts
its spend as zero. With no model configured the server uses
`claude-haiku-5-5`, which is priced.

## Caps

| Variable | Default | Meaning |
|---|---|---|
| `PROMPTSHEON_COST_PER_INVOCATION_USD` | 5 | Reject one call whose estimate exceeds this. |
| `PROMPTSHEON_COST_ORG_DAILY_USD` | 100 | Rolling 24-hour spend of one organization. |
| `PROMPTSHEON_COST_CAPABILITY_DAILY_USD` | 50 | Rolling 24-hour spend of one capability. |
| `PROMPTSHEON_SELF_EVOLVE_CYCLE_BUDGET_USD` | 1 | Spend ceiling of one self-evolve cycle. |

Values must be positive; the server refuses to boot otherwise. The estimate for
a node is its prompt (about four characters per token) plus the node's
`maxTokens`, so the check is conservative. Concurrent branches of one
organization reserve their estimate while in flight, so parallel calls cannot
all pass against the same headroom.

## Ledger

Spend is written to the `cost_ledger` table (migration 073) after each call and
read back as a rolling 24-hour sum. It survives restarts, so a restart cannot
re-open an exhausted budget. Rows older than seven days are pruned on write.
`GET /api/analytics/cost` reports spend per organization only; one tenant never
sees another's totals.

## What a blocked call looks like

The node fails with a reason beginning `cost-cap:` (for example
`cost-cap: org-daily $100 exceeded`) and an SSE `error` event of kind
`cost_cap_blocked` is broadcast. The call is not sent to the provider. A failed
call still records the spend of the tokens it used.

See [budget exhaustion](runbooks.md#budget-exhaustion) for the response.
