# Self-evolve

A self-evolve cycle measures a capability's active release against its
dataset and `selfEvolveMinScore`. When the release falls short, the goal
evolver revises the weakest node. A revision that beats the release on
held-out cases by a margin is filed as a mutation proposal. Nothing activates
automatically: the proposal needs an independent eval-suite run, approval and
the [release gate](release-gate.md).

## Enabling

Both switches are required: `PROMPTSHEON_SELF_EVOLVE_ENABLED=true` on the
server and `selfEvolveEnabled` on the capability. Otherwise a run is refused
with `409 SELF_EVOLVE_DISABLED`.

Enable it per capability with `PUT /api/capabilities/:id` and
`{ "selfEvolveEnabled": true }`; the same body accepts `selfEvolveMinScore`,
`selfEvolveMaxRevisions`, `selfEvolveCooldownSec`, `selfEvolveTargetEnv`
(`dev`, `staging` or `prod`) and `selfEvolveDatasetId`.

| Variable | Default | Meaning |
|---|---|---|
| `PROMPTSHEON_SELF_EVOLVE_ENABLED` | false | Server-wide switch. |
| `PROMPTSHEON_SELF_EVOLVE_COOLDOWN_SEC` | 900 | Default cooldown between cycles. |
| `PROMPTSHEON_SELF_EVOLVE_MAX_CONCURRENT` | 3 | Concurrent cycles across the server. |
| `PROMPTSHEON_SELF_EVOLVE_CYCLE_BUDGET_USD` | 1 | Spend cap per cycle. |

## Triggers

- `POST /api/capabilities/:id/self-evolve/run` (or `POST /api/self-evolve/run`),
  which returns 202 with the running cycle.
- `SelfEvolveMonitor`: starts a cycle when the last 24 hour mean of live
  `judge_score` (at least 5 samples) falls below the minimum. It needs
  `PROMPTSHEON_AUTO_EVAL_SAMPLE_RATE` above 0 so traces are judged.
- A `self-evolve` schedule.

## Cancel

`POST /api/capabilities/:id/self-evolve/cycles/:cycleId/cancel` cancels a
running cycle. The member who started it may, as may an admin; a cycle the
platform started (regression, schedule, observer) only an admin may. The
cancel is written to the cycle, so it works from any server sharing the
database: the server running the cycle reads it every second, aborts the
cycle's executions, judge and reviser calls in flight, and ends it
`cancelled` with what it spent. A member's cycle is recorded as the
canceller's `self-evolve.cancelled` decision; a platform cycle's own decision
is closed with the spend, without starting the governor's backoff.

## Refusals

| Status and code | Meaning |
|---|---|
| 409 `SELF_EVOLVE_DISABLED` | A switch is off. |
| 409 `SELF_EVOLVE_IN_PROGRESS` | One cycle per capability at a time. |
| 429 `SELF_EVOLVE_COOLDOWN` | Retry after the `Retry-After` seconds. |
| 409 `SELF_EVOLVE_REVISION_LIMIT` | `selfEvolveMaxRevisions` proposals already exist for the active release. |
| 409 `SELF_EVOLVE_NO_ACTIVE_RELEASE` | No active release in the target environment (default `prod`). |
| 409 `SELF_EVOLVE_DATASET_MISSING` | The evaluation dataset is gone. |
| 422 `SELF_EVOLVE_INVALID_MANIFEST` | The active manifest does not parse. |

## State

`GET /api/capabilities/:id/self-evolve` returns `enabled`, `status`
(`idle`, `running`, `healthy`, `proposed`, `no_improvement`, `failed`,
`cancelled`),
`cycleCount`, `lastEvalScore`, `lastRevisionHash`, `lastProposalId`,
`lastError`, `nextEligibleAt` and `lastCycle`. History:
`GET /api/capabilities/:id/self-evolve/cycles?limit=N`. Cycles persist in
`self_evolve_cycles`; a cycle interrupted by a restart is marked `failed` at
boot.
