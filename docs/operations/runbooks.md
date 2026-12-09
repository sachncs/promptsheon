# Runbooks

## Provider outage

Symptoms: executions and durable jobs failing with `rate_limited`,
`overloaded`, `server_error`, `network` or `timeout`; open provider circuit
breakers; rising queue age.

1. Check the provider status page and `GET /api/ready`.
2. Transient kinds retry on their own with backoff; do not resubmit by hand
   while jobs are still `queued`. Watch `GET /api/execution-jobs/metrics`.
3. If the outage is long, lower concurrency or pause submitters so the queue
   does not age past its budgets.
4. A `auth` failure is not an outage: rotate or correct the key named by
   `PROMPTSHEON_LLM_API_KEY_ENV` and restart.
5. After recovery, confirm jobs drain and failed jobs carry a clear reason.
   Jobs that exhausted `maxAttempts` need a new submission.

Self-evolve cycles that fail during an outage end as `failed` with
`lastError`; they spend nothing further and can be run again after the
cooldown.

## Budget exhaustion

Symptoms: nodes failing with `cost-cap: ... exceeded`, SSE events of kind
`cost_cap_blocked`.

1. Identify which cap fired from the reason: `per-invocation`, `org-daily` or
   `capability-daily`.
2. For `per-invocation`, the node's prompt plus `maxTokens` estimates above the
   cap. Reduce `maxTokens` or the prompt before raising the cap.
3. Inspect spend with `GET /api/analytics/cost`, or query `cost_ledger` for the
   organization and capability over the last 24 hours.
4. Look for a runaway source: a looping client, a schedule, a self-evolve
   cycle, or auto-eval sampling (`PROMPTSHEON_AUTO_EVAL_SAMPLE_RATE`).
5. Daily caps roll off by themselves as ledger rows age past 24 hours.
   To restore service sooner, raise the cap in the environment and restart.
   Never delete ledger rows to bypass a cap.

## Canary regression

An automatic rollback is recorded as a transition and an audit entry. Read the
reason, fix the candidate, and re-evaluate before promoting again. See
[release gate](release-gate.md).
