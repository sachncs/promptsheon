# Evidence and observability operations

For cross-service capacity thresholds and incident handling, see [capacity](./capacity.md)
and [incident response](./incident-response.md).

Promptsheon records immutable, tenant-scoped evidence for execution lifecycle
events, model calls, tool calls, guardrail decisions, and permission decisions.
Evidence is operationally useful without making raw prompts or outputs a
requirement: payloads are redacted and canonically hashed before persistence.

## Data contract

Every record includes an event type, schema version, occurrence time,
organization, correlation ID, and payload hash. Execution records also carry
the execution ID and immutable agent hash; step-level records carry the step
ID. The event catalogue lives in `packages/server/src/repos/evidence.ts`.

Evidence is append-only. Updates are rejected by the database trigger, so
corrections are represented as a new event rather than mutation of history.
The user-facing trace page reads evidence through
`GET /api/traces/:id/evidence`; organization-wide administrators can query or
export it through `GET /api/evidence` and `GET /api/evidence/export`.
The trace dashboard reads `GET /api/traces/summary` for seven-day throughput,
error rate, latency, token/cost totals, and model-level health breakdowns.

## Signed exports

The evidence export (`GET /api/evidence/export`) and the audit report
(`GET /api/audit/report`) can carry a detached Ed25519 signature, so an
auditor can check that a file is exactly what this deployment produced.

1. Generate a key on the host and keep it readable only by the service user:

   ```bash
   openssl genpkey -algorithm ed25519 -out /etc/promptsheon/export-signing.pem
   chmod 600 /etc/promptsheon/export-signing.pem
   ```

   Store it like any other secret (a secret manager or mounted secret in a
   container). Set `PROMPTSHEON_EXPORT_SIGNING_KEY_FILE` to its path. The
   server reads it once at startup and refuses to start if it is missing or
   not an Ed25519 private key; the key is never logged or served. Without the
   variable the exports are unsigned, and a production server logs a warning
   at startup.
2. A signed response has three headers. `x-promptsheon-signature` is the
   base64 signature over the exact response body bytes.
   `x-promptsheon-signature-key-id` is the SHA-256 fingerprint of the public
   key, and `x-promptsheon-signature-algorithm` is `ed25519`. Any change to
   the body, including reformatting the JSON, breaks the signature, so save
   the body as served.
3. Any signed-in user can fetch the current public key from
   `GET /api/evidence/signing-key` (`{ algorithm, keyId, publicKeyPem }`), and
   every key the deployment has signed with, retired ones included, from
   `GET /api/evidence/signing-keys`
   (`{ currentKeyId, keys: [{ algorithm, keyId, publicKeyPem, status }] }`,
   where `status` is `current` or `retired`). Both return 404
   `EXPORT_SIGNING_DISABLED` when no key is configured. Neither ever serves a
   private key. Give the auditor the PEMs through a channel they trust.

### Signature files

Next to a saved export, the CLI and the console both write `<file>.sig`, a
one-line JSON object:

```json
{"algorithm":"ed25519","keyId":"<sha-256 of the public key>","signature":"<base64>"}
```

The `keyId` lets a verifier holding several keys pick the one that signed the
file. CLIs before this format wrote the bare base64 signature; `evidence
verify` still reads those, and accepts them when any key in the key file
verifies the signature.

The console's **Export JSON** (Evidence) and **Download signed JSON** (Audit
reports) buttons save the response bytes unchanged and, when the export is
signed, the `.sig` file beside them. The browser may ask once to allow the
second download. Both save one page per click, named as the CLI names pages
(`<name>.json`, then `<name>.page-2.json`, ...), each with its own `.sig`.
When older evidence remains, the Evidence page says how many records and
pages are saved so far and offers **Download page N**, which continues the
same export (same filters) from the last page's `nextCursor`; a failed page
can be retried without losing the pages already saved. The Audit reports page
shows the page number, says when more pages follow, and offers **Next page**;
download each page to keep the whole range. One click per page keeps every
download a user action (browsers block a burst of automatic downloads) and
does not force thousands of files on a large organization: to save every page
at once, use `promptsheon evidence export <file>`.

### Paged evidence exports

`GET /api/evidence/export` returns at most `limit` records (default 100, at
most 500), newest first. Each response carries `cursor` (the cursor it was
asked for, or null) and `nextCursor` (null on the last page); pass
`nextCursor` back as `?cursor=` for the next page. The cursor orders by time
and then record id, so records that share a timestamp are neither skipped nor
repeated. `GET /api/evidence` returns the same `nextCursor`.

What a paged export holds, exactly:

- Every matching record that was stored before the first page was read, and
  is still stored when its page is read, is returned exactly once. Records
  are never changed after they are stored, so none moves between pages.
- A record stored while the export is paging is returned only if its
  `occurredAt` (and id) sorts after the cursor of the page that reads it:
  one that occurred earlier than the last record already returned is not in
  the export. This happens in practice: the evidence sink stamps
  `occurredAt` when an event happens and writes it later, after a batch or
  after a database lock clears ([A locked database](#a-locked-database-503-database_busy)),
  so a record can be stored with a time the export has already passed.
- A record deleted by a retention sweep while the export is paging is
  missing if its page had not been read yet.

To export a closed period completely, pass `before=` the period's end and
start the export once the period has ended and the evidence sink has
drained (no `promptsheon_evidence_queue_depth` backlog, no lock in the
logs); nothing then stored can sort into it. Comparing two exports of the
same closed period is the check that nothing arrived late.

The cursor stays on time order, not insert order, on purpose. A newest-first
export in insert order (by `created_at` or rowid) would leave out every record
stored during paging, the late ones included, so it would not close this gap;
it would only make the export a snapshot of what existed at its start. Only
an oldest-first insert order would pick up late records, and that would
reverse the newest-first order the console, CLI and API callers rely on.
SQLite may also renumber an implicit rowid on `VACUUM`, which would break
cursors that hold one.

A signature covers one response, so each page is signed on its own. The CLI
saves every page as its own file with its own `.sig`: the first page is the
file you name, and later pages are `<name>.page-2<ext>`, `<name>.page-3<ext>`,
and so on. Merging the pages into one file would leave nothing that signs it.
Because each signed page names its own cursor and the next one, an auditor can
check that the chain is complete: page 1 has `cursor: null`, each page's
`cursor` equals the previous page's `nextCursor`, and the last page has
`nextCursor: null`. A new export removes `.page-N` files and `.sig` files
left beside the file by an earlier, longer or signed export.

The CLI writes the pages into a temporary directory beside the file
(`.<name>.export-XXXXXX`) and moves them into place only after every page
has arrived. An export that fails partway (a dropped connection, a server
error, a repeated cursor) removes the temporary directory and leaves the
previous complete export, every page and `.sig`, exactly as it was.

### Paged audit reports

`GET /api/audit/report` is paged the same way. A page holds at most 1000
entries, in chain (append) order; `limit` sets a smaller page, and a larger
`limit` (up to 10000, accepted as before paging) is capped at 1000, with the
rest on later pages. Each page carries `cursor` (null on the first page) and
`nextCursor` (null on the last); pass `nextCursor` back as `?cursor=` with the
same filters for the next page. A request without a cursor gets the first page,
so existing callers keep working, but must follow `nextCursor` to see a range
larger than one page. A cursor the server did not issue is refused with 422
`VALIDATION_ERROR`.

Each page is a complete report on its own: `filters` (actor, resource, action
and the effective `limit`), `range` (`fromTime`, `toTime`), `cursor`,
`nextCursor`, `entryCount` (entries in this page), `chainValid` and
`chainHead` (the organization's newest audit entry hash when the page was
generated, so a range paged while entries are still being written may show a
later head on a later page). The `sha256-content-v1` `signature` field and the
detached Ed25519 signature both cover the whole page, cursors included, so the
same chain check applies: page 1 has `cursor: null`, each page's `cursor`
equals the previous page's `nextCursor`, and the last page has
`nextCursor: null`.

With the CLI:

```bash
promptsheon evidence export evidence.json        # writes evidence.json(.sig), evidence.page-2.json(.sig), ...
promptsheon evidence signing-keys > export-signing.keys.pem   # current and retired keys
promptsheon evidence verify evidence.json export-signing.keys.pem          # exits 10 if invalid
promptsheon evidence verify evidence.page-2.json export-signing.keys.pem
```

`evidence verify` picks the key whose id the `.sig` file names. A key id that
is not in the key file fails (`INVALID: ... not in the key file`, exit 10),
even when another key in the file would verify the signature.

Without Promptsheon tooling (OpenSSL 3 or later and `jq`), with the one public
key whose id the `.sig` file names saved as `export-signing.pub.pem`:

```bash
jq -r .keyId evidence.json.sig                   # which key signed it
jq -r .signature evidence.json.sig | base64 -d > evidence.sig.bin
openssl pkeyutl -verify -pubin -inkey export-signing.pub.pem -rawin \
  -in evidence.json -sigfile evidence.sig.bin
```

### Rotating the signing key

1. Generate a new key at a new path (for example
   `/etc/promptsheon/export-signing-2026-12.pem`) as in step 1 above.
2. Append the old public key to the retired keys file, for example
   `openssl pkey -in /etc/promptsheon/export-signing.pem -pubout >> /etc/promptsheon/export-signing.retired.pem`,
   and set `PROMPTSHEON_EXPORT_SIGNING_RETIRED_KEYS_FILE` to that file. It
   holds SPKI PEM Ed25519 public keys only; text between the PEM blocks (such
   as a `# rotated 2026-12` comment) is ignored.
3. Point `PROMPTSHEON_EXPORT_SIGNING_KEY_FILE` at the new key and restart.

The server refuses to start if the retired keys file is missing, holds no
public key, holds any other kind of PEM block (such as a private key put there
by mistake), or holds a key that is not Ed25519; the message names the block
number, never its contents. The retired keys file needs
`PROMPTSHEON_EXPORT_SIGNING_KEY_FILE`. The current key is served once, as
`current`, even if the retired file also lists it. The startup log names the
current and retired key ids, never a key.

## Redaction policy

Redaction runs at the persistence boundary and also on trace span fields and
structured log paths. Known credential keys, key/value secrets, email
addresses, SSNs, and payment-card-like values are replaced before storage or
telemetry emission. Do not add raw credentials, complete authorization
headers, or unrestricted prompt/output logging to new instrumentation.

If a new sensitive field is introduced:

1. Add a focused redaction test containing the field name and representative
   value.
2. Confirm the value is absent from evidence, trace spans, exports, and logs.
3. Record the retention class and update the event contract if the field is
   user-visible.

## Retention and deletion

The default evidence retention is 90 days. An administrator can set an
organization-specific value from 1 to 3650 days with
`PUT /api/orgs/:id/retention`, then run an immediate scoped sweep with
`POST /api/orgs/:id/retention/sweep`. Add the validated `retentionClass` query
parameter to delete one evidence class; omit it to sweep all classes. The
background sweeper performs the all-class operation every six hours. Deletions
are organization-scoped and are recorded in the audit chain; audit entries
themselves are not swept.

Use the organization retention API for deletion requests rather than issuing
SQL directly. Verify the returned `evidence_records` deletion count and run a
scoped evidence query afterward to confirm that the cutoff was applied.

## Throughput and failure behaviour

Evidence writes are asynchronous and bounded. Low-priority events may be
dropped when the buffer is saturated; execution failures, cancellations,
guardrail decisions, permission decisions, and observed errors are retained
preferentially. Writer failures are swallowed by the sink so core execution
state remains authoritative. The sink is flushed during graceful server
shutdown.

For high-volume distributed traces, configure the OpenTelemetry collector or
SDK with a parent-based ratio sampler, for example
`OTEL_TRACES_SAMPLER=parentbased_traceidratio` and
`OTEL_TRACES_SAMPLER_ARG=0.1`. Evidence records remain the authoritative
policy/error/release history and are not replaced by trace sampling.

When investigating evidence lag, inspect queue depth and writer errors in the
service logs, then compare the execution timeline with the evidence query.
Increasing the buffer should be preceded by measuring memory and write
throughput; it is not a substitute for fixing a slow database or retention
backlog.

## A locked database: `503 DATABASE_BUSY`

When another process (a second server, a backup, a migration) holds the
SQLite write lock past the busy timeout (`PROMPTSHEON_DB_BUSY_TIMEOUT_MS`,
250 ms by default), a request whose write meets the lock is refused with
`503`, `Retry-After: 1` and
`{ error: { code: 'DATABASE_BUSY', message, nothingKept } }`. The refused
statement's transaction rolled back. The contract a client may rely on:

- `nothingKept: true` means the request changed no row and paid for no model
  call: the server's connection changed no row while the request was in
  flight, and the spend gate admitted no model call on the request's behalf,
  counting calls the request started without awaiting them. Sending it again
  cannot do anything twice. A row changed by another request or a background
  job meanwhile also makes it `false`, so the answer errs towards not
  repeating; a model call made by a background job does not count against a
  request.
- `nothingKept: false` means the request may have kept a write or spent money
  before it was refused. A POST is not sent again unless the caller marks it
  idempotent (execution submit, which carries an idempotency key).
- A GET, PUT or DELETE is sent again whatever `nothingKept` says. Every PUT
  and DELETE handler keeps its change, any rows that go with it and its audit
  entry in one transaction, so a refusal kept none of them and the retry makes
  the change afresh: a revoked API key is revoked and audited once, not left
  revoked without an entry or answered 404. `AuditChain.recordChange` is how a
  handler does this; `AuditChain.append` itself writes the entry and the chain
  head together.

The frontend API client, the SDK and the CLI send a refused request again after
`Retry-After`, at most 3 times, and only when the rules above allow it
(`databaseBusyRetryDelayMs` in `packages/shared/src/http-retry.ts`). Tests:
`database-busy.test.ts` (row and model-spend accounting) and
`busy-atomic-writes.test.ts` (API key revoke and create, the audit chain head,
autonomy settings).

## Alerting baseline

Alert rules are created on **Alerts → Rules** (or `POST /api/alert-rules`) and
evaluated by the server every minute. A rule raises one alert once its
condition has held for the rule's `duration` seconds and resolves it when the
condition clears; active alerts are listed on **Alerts → Active**. Each rule
type measures one signal over the rule's `window` (seconds, default 300):

| Rule type | Measure | Fires when | Starting threshold | Response |
| --- | --- | --- | ---: | --- |
| `queue-age` | wait of the oldest job due to start | above threshold (s) | 60 | inspect worker capacity and provider latency |
| `error-rate` | share of finished runs that failed | above threshold (0–1) | 0.05 over 300 s | inspect the evidence failure events and provider/model split |
| `latency` | p95 run duration | above threshold (ms) | 2000 over 300 s | inspect model, tool, and guardrail spans |
| `spend-burn` | model spend booked | above threshold (USD) | your hourly budget over 3600 s | check routing changes and token budgets |
| `watchdog-trip` | runs a watchdog stopped part of | above threshold (count) | 0 | open the run's trace; the `watchdog.tripped` evidence names the node, and its `kind` says which watchdog: `loop` (the same tool call repeated; names the tool) or `drift` (a step left the confirmed intent; nothing that depends on it starts, steps independent of it finish and are kept, and the run is then paused until a person resumes or cancels it) |
| `context-loss` | context drops, retries and truncated tool output | above threshold (count) | 0 | open the run's trace; the `context.lost` evidence names what was lost |
| `eval-regression` | newest completed evaluation of each canary or active release | below threshold (0–1) | 0.85 | review the release's evaluation before promoting |
| `canary-drift` | canary score against the active release it replaces | drop above threshold | 0.1 | hold or roll back the canary |
| `approval-window` | releases waiting in review | older than the window | window 86400 s | chase the reviewers |

Evidence writer drops and write failures are counted by the evidence sink and
exported on `GET /metrics` as `promptsheon_evidence_events_total{outcome="dropped"}`
and `{outcome="write_failed"}`; alert on any increase in your Prometheus. The
endpoint exists when `PROMPTSHEON_METRICS_TOKEN` is set and also exports queue
depth by state, the oldest due job's age and active alerts by severity, all as
install-wide totals. These are starting thresholds, not universal
SLOs. Alert rule changes should be reviewed with the owning team and recorded
with the release or incident that motivated them.

## Verification checklist

- Run the server typecheck and evidence/trace/retention tests.
- Exercise an execution and confirm one trace root plus correlated evidence.
- Confirm an export contains no test secret, token, cookie, or authorization
  value.
- Run a scoped retention sweep in a test organization and verify tenant
  isolation.
- Confirm the trace detail page shows spans, evidence, cost, latency, and
  evaluation results for the same trace ID.
