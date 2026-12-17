# Durable execution operations

Durable execution jobs are stored in SQLite and addressed by an immutable
agent-specification hash. Submit work under a workspace:

```http
POST /api/workspaces/{workspaceId}/execution-jobs
Idempotency-Key: request-123
```

The JSON body contains `agentHash`, `inputs`, `idempotencyKey`, and an optional
`maxAttempts` between 1 and 10. The API returns `202` with a queued job. Repeat
the same request key with the same hash and input to receive the original job;
reuse it with different content returns `409`.

Observe or cancel a job with the workspace-scoped GET and cancel endpoints. The
job lifecycle is `queued → running → completed|failed|cancelled|timed-out`.
Workers claim leases atomically and renew them while an attempt is active. An
expired lease is requeued while attempts remain and is failed after the
configured maximum. Each attempt also has a maximum wall-clock duration, so a
lost lease or hung handler fails closed rather than running indefinitely.
Process shutdown (SIGTERM or SIGINT) stops admitting requests, aborts active
handlers and requeues them, so a restart does not silently lose work. A caller
still waiting on a run, such as a buffered `POST /api/executions`, is answered
`503 SERVER_STOPPING` with `Retry-After` and the job id instead of holding the
shutdown open; the job resumes when a server is back. A process killed without
a signal it can handle (SIGKILL, power loss) leaves its jobs leased: they are
reclaimed once the lease expires, so recovery takes up to one lease.

Each worker enforces global and per-organization concurrency limits, bounded
retry backoff with jitter, input/token/cost/wall-clock budgets, and an
`AbortSignal` propagated to the execution adapter. Queue depth, state counts,
and oldest queued time are available from `GET /api/execution-jobs/metrics`.

The executor also applies process-local provider and tool concurrency gates.
Provider calls default to eight concurrent operations per provider and tool
calls default to sixteen per provider/tool pair. Queued waits are cancelled
with the execution signal. Provider and tool calls use independent circuit
breakers so a failing dependency does not consume the entire executor's
capacity.

Multi-step DAG executions persist one checkpoint per node. A recovered job
loads completed checkpoints by execution ID and skips those nodes, avoiding
duplicate completed work after a crash. Checkpoint output is retained for
recovery and should be treated as execution data by storage and retention
operations.

Operational invariants:

- Never manually edit a job state in SQLite; use the repository transition API.
- A worker lease must be shorter than the process supervisor’s shutdown grace
  period or recovery will be delayed.
- Increasing concurrency requires observing queue age, SQLite contention, model
  provider saturation, and budget-exhaustion rates together.
- Provider/tool adapters are wrapped by the executor's shared
  `CircuitBreaker` and concurrency gates; adapter failures should still be
  classified before handing them to the worker retry policy.

## Preconditions

A capability's enabled preconditions run on the server before anything
invokes it: a run (`POST /api/executions`, answered, streamed or followed) and
every attempt of it on a worker, a replay, an executed suite run
(`POST /api/eval-suites/:id/execute`) and its resume, a release evaluation
(`POST /api/releases/:id/evaluate` and `eval` schedules), a red-team campaign
(on demand, on `red-team` schedules and on each release candidate) and a
self-evolve cycle (on demand, on `self-evolve` schedules, on a live-score
regression and from the observer). The first that does not pass refuses the
work with `409 PRECONDITION_FAILED`, naming it, before anything is recorded or
sent to a model. A streaming run (`Accept: text/event-stream`) gets an `error`
event (`event: run_refused`, with the same `code`, `message` and
`precondition`) before its `done` event. Work the platform starts on its own
is refused the same way: the schedule's decision is settled `failed` with the
precondition's message, and a release candidate's missing campaign is audited
as `release.red_team_not_started`.

Each precondition runs without a shell, with an environment built from
nothing, in a throwaway working directory, and only if its program is listed
in `PROMPTSHEON_PRECONDITION_EXECUTABLES` (none by default). See
`packages/server/API.md` for the details.

### Running preconditions as a dedicated account

By default a precondition runs as the server's own user, with that user's
filesystem and network access. To run every precondition as a dedicated
account instead, set:

```bash
PROMPTSHEON_PRECONDITION_USER=promptsheon-checks   # an account name or numeric uid
```

Each precondition's process then gets that account's uid and primary gid (and
no supplementary groups), and its working directory is handed to it. The
account should own nothing and be able to read only what its checks need:

```bash
useradd --system --no-create-home --shell /sbin/nologin promptsheon-checks
```

The server must be able to switch to the account: run it as root, or grant it
`CAP_SETUID`, `CAP_SETGID` (to start the process as the account), `CAP_CHOWN`
(to hand it its working directory) and `CAP_KILL` (to kill one that overruns
its timeout or output cap). Under systemd, a drop-in does this without root:

```ini
# /etc/systemd/system/promptsheon.service.d/preconditions.conf
[Service]
AmbientCapabilities=CAP_SETUID CAP_SETGID CAP_CHOWN CAP_KILL
CapabilityBoundingSet=CAP_SETUID CAP_SETGID CAP_CHOWN CAP_KILL
```

The working directories are made under the server's temporary directory
(`TMPDIR`, `/tmp` by default), which the account must be able to traverse.

**It fails closed.** At startup the server resolves the account with
`/usr/bin/id`, then proves it can use it: it hands a working directory to it,
runs `/usr/bin/id -u` as it there, and starts and kills `/bin/sleep` as it.
The server refuses to start, with an error naming
`PROMPTSHEON_PRECONDITION_USER` and the reason, when the account does not
exist, is root, is the server's own user, cannot be switched to, or on a
platform without uids (Windows); it never falls back to running preconditions
as itself. Unset the variable to run them as the server's user again. The
startup log records the account in use (`preconditions run as a dedicated
account`).

A dedicated account limits what an allowed program can read and write; it
does not cut its network access. Where that matters, keep the allow-list to
local checks, or run the server in a container or network namespace that
limits egress.
