# Cost control

Every model call is priced and admitted against spend caps before it is sent.

## Pricing

`packages/server/src/llm/pricing.ts` is the only price table. `computeCostUsd`
converts token usage to USD for the router, gateway, executor and metrics.
`claude-haiku-5-5` costs $0.10 per million input tokens and $0.50 per million
output tokens for prompts up to 100k tokens (a higher tier applies above that).
A model with no verified price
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

### Run budget

A durable execution is also held to its agent specification's
`resourceBudget.maxCostUsd`. Before every model call, including each
follow-up call in a tool loop, the run's settled spend plus the estimates of
its in-flight calls plus the new call's estimate must fit within the budget,
or the call is refused with a `run budget $X exceeded` reason and the run
fails. A call that bills more than its estimate can carry the run past the
budget by that difference, and no further call starts. The run budget is
checked together with the caps above, so it applies when a cost cap is
configured, which it always is in production.

### Per-person daily quotas and per-run holds

An admin can give a member a daily quota (Admin › Quotas,
`/api/admin/user-quotas`): runs, tokens and cost per UTC day. A durable job
(a manifest run, an agent specification run or a goal evolution) reserves its
share of the quota when it is submitted, and the reservation counts against
the quota only while the job is queued or running. What a job reserves:

- A dimension it declares a ceiling for is reserved whole: a run's
  `maxCostUsd`, an agent specification's budget, a goal evolution's
  `costBudget`. A ceiling larger than what remains is refused.
- Any other limited dimension is reserved at the policy's per-run cap,
  `runCapPercent` of the daily limit (default 25%, set per policy, 1 to 100;
  migration 139), rounded down and never below one unit, and never more than
  what remains of the day. A run without a cost ceiling is then held to that
  cap: the executor enforces it as the run's cost budget.

So with the default four runs can be in flight on a fresh day's allowance, and
more once runs settle. When a job ends its actual spend is settled into the
day's usage and the rest of its hold is released, so later runs can use it.
The quota page shows each policy's per-run cap and what the member's queued
and running jobs hold now (`reserved` on each quota).

The token hold is a reservation only: token use is not stopped mid-run, it is
settled when the run ends. Cost is enforced through the run budget above.

A request that does not fit answers `429 USER_QUOTA_EXCEEDED` at submission.
When it fits at submission but no longer fits when the worker starts the job
(other runs settled spend in between), the job fails with an error starting
`USER_QUOTA_EXCEEDED:` and no model call is made; a synchronous run, a replay
or a goal evolution waiting for that job answers `429 USER_QUOTA_EXCEEDED`,
never a 500. A 429 is used rather than a 409 so a late refusal reads the same
as one at submission.

### Live canary scoring

A canary judged on live traffic (see Releases › Canary rules) scores a sample
of its runs and of the stable release's runs for the same segment with the
release's scorers. A judged scorer is a model call billed to the
organization's `eval-judge` capability through the same caps and ledger, so a
spent cap leaves the sample recorded as `error` with no call; deterministic
scorers (`exact`, `regex` and the like) cost nothing. The default sample rate
is 5% and can be set per canary, 0 to turn it off.

## Ledger

Spend is written to the `cost_ledger` table (migration 073) after each call and
read back as a rolling 24-hour sum. It survives restarts, so a restart cannot
re-open an exhausted budget. Rows older than seven days are pruned on write.

In the same transaction, each booked call is added to its day's row in
`capability_cost_rollups` (migration 135): per organization, billed-to
capability (or platform agent label, such as `intent-planner`) and UTC day,
with the spend and the number of calls. The rollups are kept after the calls
are pruned. Cost & analytics (`GET /api/analytics/cost`) and the budget
forecast read them, so they count exactly the spend the caps and the spend
alerts count. Nothing else writes them. `GET /api/analytics/cost` reports
spend per organization only; one tenant never sees another's totals.

Each row also keeps the call's prompt tokens and how many of them were read
from or written to the prompt cache (migration 091), when the provider reported
usage. Spend booked from an estimate has no split.

## Prompt-cache report

`GET /api/analytics/prompt-cache?days=1..7` (default 1) lists, for the
caller's organization, each capability's calls, prompt tokens, cache reads and
writes, and `hitRate`, the share of prompt tokens read from the cache, busiest
capability first. A capability whose hit rate stays near zero is re-sending a
long prompt at the full input price, or its stable prefix is under Claude's
minimum cacheable length. The ledger keeps seven days, so the report looks
back at most a week.

## Reconciliation with the Anthropic bill

With `PROMPTSHEON_ANTHROPIC_ADMIN_KEY` set to an Anthropic Admin API key, the
server compares its ledger with what Anthropic billed, once per UTC day. Each
hour it looks at the day that ended at least a day earlier (Anthropic's
figures take up to 24 hours to settle), skips it until Anthropic reports data
refreshed past the end of that day, and reconciles it once. The provider's
figure comes from the Usage and Cost Analytics API
(`GET /v1/organizations/analytics/cost`), after discounts and before credits,
restricted to `PROMPTSHEON_ANTHROPIC_API_KEY_ID` when set.

A model call a cancel or time limit cuts off reports no usage, yet Anthropic
may bill the work it did, so a run's executor books the call's reservation,
its worst-case estimate, marked `estimated` in the ledger. The caps count it
like any other spend. Those amounts are upper bounds, so the bill can be lower
than the ledger by up to their sum.

A day matches when the bill is at most $0.01 or 1% of the bill (whichever is
larger) above the ledger total, and at most that tolerance plus the day's
estimated amounts below it. Each reconciled day is stored in the
`cost_reconciliations` table with `ledger_estimated_usd`, the estimated part
of its ledger total; a mismatch is also logged as a warning,
`cost ledger disagrees with the provider bill`, with both totals, the
estimated part and the difference. A mismatch means a price in the server's table is wrong, a call
path spends without booking, or the API key is used outside this server.

The comparison sums every organization's spend, so it is operator data: it is
not served to any organization. The check assumes Anthropic is the only
provider the server bills; the ledger does not record which provider a cost
came from.

Two Claude calls are not in the ledger by design, and add to the bill:

- The onboarding connection test (`/api/bootstrap/validate-llm`) sends one
  request of at most 16 output tokens with the key being tested, before it is
  saved. It is far below the tolerance.
- The firewall sidecar forwards another application's requests with that
  application's own credentials. If it fronts an app using the same Anthropic
  key, set `PROMPTSHEON_ANTHROPIC_API_KEY_ID` to the server's key so the
  comparison counts only the server's own usage.

## What a blocked call looks like

The node fails with a reason beginning `cost-cap:` (for example
`cost-cap: org-daily $100 exceeded`) and an SSE `error` event of kind
`cost_cap_blocked` is broadcast. The call is not sent to the provider. A failed
call still records the spend of the tokens it used.

See [budget exhaustion](runbooks.md#budget-exhaustion) for the response.
