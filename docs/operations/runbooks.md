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

## Audit replication

The audit chain can be shipped to a standby copy by the replicator daemon
(`pnpm --filter @promptsheon/server db:replicate`), which runs next to the
primary with `PROMPTSHEON_PRIMARY_DB` and `PROMPTSHEON_REPLICA_TARGET` set
(`file:/path/replica.db`, or the base URL of a replica server). A file
replica is migrated when the daemon starts, waiting up to
`PROMPTSHEON_MIGRATION_LOCK_TIMEOUT_MS` (default 120000, 0 to 3600000, the
server's setting) for another process's write lock; the daemon refuses an
out-of-range or non-integer value before it opens either database, and stops
with `SQLITE_BUSY` when the wait runs out.

A replica server runs with `PROMPTSHEON_AUDIT_REPLICA=true` and a random
`PROMPTSHEON_AUDIT_REPLICA_INGEST_TOKEN` of at least 32 characters
(`openssl rand -hex 32`); the daemon is given the same token. Only then does
the server serve `POST /api/audit/ingest` and `GET /api/audit/replication-state`,
and they accept nothing but `Authorization: Bearer <token>`: organization API
keys are refused. A production replica without a token refuses to start; a
primary must not set the token.

Known limitation: this release does not yet serve those two routes even on a
configured replica, so an HTTP replica target answers 404 and the daemon exits
on its first resume query. Replicate to a `file:` target until it does.

A replica must take no writes of its own that append audit entries (users,
API keys, workflow runs and so on). A local entry moves the replica's head to
its own row, after which every replicated frame is refused with
`409 CHAIN_MISMATCH` and replication stops for good. Use the replica only for
reads and `GET /api/audit/verify` until it is promoted.

The replica accepts a frame only if it extends its own chain: the frame's
previous hash is the replica's head and its entry hash matches its content.

- `409 CHAIN_MISMATCH`: a frame is missing, the primary's chain forked, or
  the replica appended an entry of its own. Restart the daemon; it resumes
  from the replica's `replication-state`. If it persists, compare
  `GET /api/audit/state` on both hosts and run `GET /api/audit/verify` on the
  primary. A replica that appended its own entries must be rebuilt from a copy
  of the primary.
- `409 CONFLICT`: the replica holds a different entry under the same id.
  Treat it as tampering on one side; do not delete rows to clear it.
- `422 HASH_MISMATCH`: the frame does not match its hash. Treat it as
  tampering or corruption on the primary and run `GET /api/audit/verify` there.
- `422 UNKNOWN_USER`: the entry's author does not exist on the replica. Create
  the user on the replica, then restart the daemon.
- `401 UNAUTHORIZED`: the daemon's token differs from the replica's.

To fail over, run `pnpm --filter @promptsheon/server db:failover` with
`PROMPTSHEON_FAILOVER_FROM` (primary) and `PROMPTSHEON_FAILOVER_TO` (replica).
It only checks that the replica is not behind or ahead of the primary and
modifies neither database. If it passes, stop the primary, point
`PROMPTSHEON_DB_PATH` at the replica and restart.
