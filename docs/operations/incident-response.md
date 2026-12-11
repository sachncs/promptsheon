# Incident response

This runbook covers the first response for a self-hosted Promptsheon node. It
assumes an operator has shell access to the installation and can inspect
structured logs. Never paste API keys, vault material, authorization headers,
or raw prompts into an incident ticket.

## First five minutes

1. Record the UTC start time, deployment SHA, migration version, host, and
   affected organization(s).
2. Check process and dependency state:

   ```bash
   curl -fsS http://127.0.0.1:8080/api/health
   curl -fsS http://127.0.0.1:8080/api/ready
   ```

3. Check queue depth/age in the Operations page or
   `GET /api/execution-jobs/metrics` using an administrator session.
4. Check structured logs for `server.started`, `execution.failed`, evidence
   writer failures, circuit-breaker transitions, and shutdown/drain events.
5. Declare the incident if the issue affects availability, tenant isolation,
   evidence integrity, release routing, or the configured error budget.

## Symptom playbooks

### Readiness is failing

- If health is failing, inspect SQLite availability and filesystem capacity.
- If health is healthy but readiness is failing, the process is draining or the
  database probe is unavailable; do not send new traffic to the node.
- Restore service only after `/api/ready` returns `200` and the deployment
  supervisor reports the process as accepting traffic.

### Queue age or pending jobs are growing

- Compare queued, running, and oldest queued time.
- Check provider/tool circuit breakers, worker count, SQLite contention, and
  budget-exhaustion rates together.
- Do not raise the queue limit as the first response. Cancel only explicitly
  approved work, and preserve idempotency keys for retries.
- After remediation, verify queue age falls and no jobs remain stranded in
  `running` beyond the lease window.

### Evidence lag or drops are reported

- Inspect evidence sink queue, dropped, accepted, and writer-failure metrics.
- Critical policy/error/release events must be present after a flush; compare
  the execution timeline with `GET /api/evidence`.
- Do not delete evidence during the incident. Use the retention workflow only
  after the incident owner approves the scope.

### A release is unhealthy

- Stop promotion/canary changes and identify the exact immutable manifest hash.
- Use the release rollback endpoint or console action; do not edit lifecycle
  state directly in SQLite.
- Verify the active release resolves to the expected hash and confirm the
  rollback transition appears in the audit chain.

### Suspected secret or tenant-isolation incident

- Treat it as a security incident: restrict access, preserve logs, and rotate
  the affected credential through the vault/provider control plane.
- Do not reproduce with a real secret. Use the recorded-Claude test suites,
  whose replay endpoint never forwards a key, and the redaction tests.
- Verify organization-scoped queries, API-key revocation, and audit records
  before restoring access.

## Recovery and verification

1. Capture a verified SQLite backup before destructive repair:

   ```bash
   PROMPTSHEON_DB_PATH=/var/lib/promptsheon/promptsheon.db \
   PROMPTSHEON_BACKUP_PATH=/var/backups/promptsheon/latest.sqlite \
   pnpm --dir packages/server db:backup
   ```

2. Verify CAS objects before restoring or promoting a node:

   ```bash
   PROMPTSHEON_CAS_PATH=/var/lib/promptsheon/.promptsheon \
   pnpm --dir packages/server cas:verify
   ```

3. Stop the server and restore only after confirming the target path. The
   restore command verifies the source first, requires an explicit operator
   acknowledgement, and replaces the destination atomically. It moves the
   destination's `-wal`, `-shm` and `-journal` files aside before the swap and
   deletes them once it succeeds: they belong to the database being replaced,
   and SQLite would otherwise replay their frames over the restored pages. If
   the swap fails they are put back (a file that cannot be put back is left
   as `<file>.pre-restore` and the error says so). Anything the stopped server
   had not checkpointed is discarded on success, so take the backup in step 1
   first:

   ```bash
   PROMPTSHEON_RESTORE_SOURCE=/var/backups/promptsheon/latest.sqlite \
   PROMPTSHEON_RESTORE_PATH=/var/lib/promptsheon/promptsheon.db \
   PROMPTSHEON_RESTORE_CONFIRM=I_UNDERSTAND \
   pnpm --dir packages/server db:restore
   ```

   To undo a failed upgrade, restore the copy the server takes before it
   applies pending migrations: `backups/pre-migrate-v<N>-<timestamp>.sqlite`
   beside the database, where `<N>` is the schema version it was taken at.
   The server refuses to start on a database whose schema is newer than its
   own migrations, so roll the release back together with the database.
   An admin can read the running server's schema with `GET /api/admin/schema`:
   `schemaVersion` is the database's, `servedSchemaVersion` the one the
   process started on, and `current` is false when they differ (`/api/ready`
   then reports not ready).

4. Run the relevant server, evidence, queue, backup, and CAS tests. Repeat
   `/api/health` and `/api/ready` checks, then run the browser suite, which
   replays recorded Claude exchanges.
5. Compare the recovered release hash, audit-chain head, evidence counts, and
   queue metrics with the incident record.

### Restore drill

Rehearse the procedure before you need it, on a database the size of
production. The drill builds a migrated database through the real
repositories (traces, spans and a genuine audit hash chain), backs it up and
restores it with the commands above, and fails unless the restored copy
passes the SQLite integrity check, has the same row count in every table and
the same migrations, and its audit chain still verifies:

```bash
PROMPTSHEON_DRILL_DIR=/var/tmp/promptsheon-drill \
PROMPTSHEON_DRILL_TRACES=200000 \
pnpm --dir packages/server db:restore-drill
```

It writes only to the given empty directory. Each trace adds five spans and
one audit entry. Recorded 2026-12-10 on an arm64 laptop with Node `v26.11.0`:
200,000 traces gave 1,400,096 rows and a 1,638 MiB database; backup took
2.4 s, restore 5.3 s; all 111 tables and 75 migrations matched and the audit
chain verified. Attach the drill's JSON output, from your own storage, to the
release review.

## Closure

Close only when impact, timeline, root cause, detection gap, remediation, and
follow-up owner are recorded. Attach benchmark or recovery evidence and note
any accepted SLO or data-retention deviation.
