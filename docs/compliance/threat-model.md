# Threat model — promptsheon

Built using STRIDE-class categories. The list below is the inventory
we walk through before any new architecture proposal lands. Each
mitigation names the code or test that carries it; a claim with no
such anchor does not belong here.

No external penetration test has been performed. The evidence below
is internal: automated tests, two internal leak sweeps, semgrep and an
authenticated OWASP ZAP API scan (see
[`docs/security/asvs-l2.md`](../security/asvs-l2.md)).
`docs/compliance/pen-test-plan.md` is the scope a third party would
be given.

## Assets

| Asset | Where it lives | Sensitivity |
|---|---|---|
| Customer prompts + outputs | `trace_spans.input_text / output_text`; persisted for replay (T3-1). | **High** — may contain PII, credentials, or trade secrets. |
| Audit chain | `audit_entries` (append-only, hash-linked). | **High** — integrity is the audit's whole point. |
| Vault secrets (API keys, LLM keys) | `vault_secrets` table, AES-256-GCM. | **Critical** — leak = full account takeover. |
| Operator signing keys (ed25519) | `signing_keys` table. | **Critical** — leak = impersonation of releases. |
| Releases / capability manifests | `manifest_dag` table. | **High** — product-defining. |
| Maker-checker approvals | `manifest_approvals` table. | **High** — governance integrity. |
| Org settings (residency, KMS provider) | `org_settings`. | **Medium** — affects cross-region data flow. |

## STRIDE-class threats

### Spoofing

- **S-1**: A caller claims another identity. **Mitigation**: the
  server reads identity only from a credential, never from request
  headers such as a user or organization id. Credentials are API
  keys (stored as SHA-256 hashes, optionally expiring), the browser
  session cookie that carries one (`HttpOnly`, `SameSite=Lax`,
  `Secure` over TLS, 7 days), and agent SVIDs (ed25519-signed,
  revocable, limited to their scope's routes). With authentication
  off, every request is one development principal, and
  `PROMPTSHEON_NODE_ENV=production` refuses to start with
  authentication off (`src/config/validate.ts`). Tested in
  `test/auth-middleware.test.ts`. There is no single sign-on login:
  the OIDC routes only store an organization's IdP settings.
- **S-2**: Forge an audit-chain entry. **Mitigation**: the chain
  is hash-linked; `/api/audit/verify` flags any mutation.

### Tampering

- **T-1**: A malicious actor with DB access rewrites an audit
  entry. **Mitigation**: append-only enforcement at the
  application layer + verification endpoint + tamper-evident
  hash chain.
- **T-2**: An attacker injects a node into a DAG that executes
  arbitrary code. **Mitigation**: the DAG validator
  (`validateDag`) checks structural invariants; the executor
  routes node invocations through the Strands SDK which only
  understands the registered tool adapters.

### Repudiation

- **R-1**: A user denies they approved a release. **Mitigation**:
  audit chain + maker-checker log both the request and the
  approval event with actor_id + timestamps.

### Information disclosure

- **I-1**: Trace spans leak customer prompts to the LLM provider.
  **Mitigation**: the executor only forwards to the configured
  provider; the prompt-security scanner (T2-3) flags obvious
  PII / injection patterns before save.
- **I-2**: Vault secrets leak via log lines. **Mitigation**: pino
  redact list covers `apiKey`, `authorization`, `*.token`.
- **I-3**: Customer A reads customer B's data. **Mitigation**:
  the organization comes from the caller's current membership
  (`orgContextMiddleware`), never from the request, and repository
  queries filter by it. `test/security/tenant-schema.test.ts`
  classifies every table as tenant, tenant-via-parent, user or
  global and fails on any query of a tenant table that does not
  filter by organization unless a reviewed allowlist entry states
  why it is safe (unused, scoped by its caller, or cross-tenant by
  design); `test/tenancy-*.test.ts` call routes across two
  organizations. **Residual risk**: an allowlisted statement is safe
  only while its callers keep scoping it, and a new route can still
  load a record by id and forget to compare its organization; both
  are review-dependent.

### Denial of service

- **D-1**: An attacker overwhelms the gateway with cheap
  cache-busting requests. **Mitigation**: rate limiter per
  actor + per-IP, plus the content-hash cache.
- **D-2**: A large manifest_dag query starves the executor.
  **Mitigation**: pagination on every list endpoint; the
  executor runs in-process with bounded concurrency.
- **D-3**: An anonymous caller repeats `GET /api/audit/verify`,
  which re-hashes every organization's audit chain. **Mitigation**:
  verification is remembered per chain head and SQLite data version
  (`AuditChain.verifyCurrentHead`), so a repeat costs nothing until
  the chain changes.
- **D-4**: A member floods invocations of a capability with
  preconditions so the server spawns a process per call.
  **Mitigation**: a check's result is reused for 15 seconds per
  precondition and concurrent invocations share one run, so a
  precondition starts at most about once per 15 seconds per server;
  each run is bounded by its timeout and output cap.

### Elevation of privilege

- **E-1**: A reader-role user mints an admin API key. **Mitigation**:
  role-escalation cap on `POST /api/api-keys`; even an admin
  can't mint a key higher than their own.
- **E-2**: A user edits a manifest to include a prompt injection
  that escalates to a system-level tool call. **Mitigation**:
  prompt-security scanner (T2-3) flags obvious patterns; the
  executor's tool list is the allowlist.
- **E-3**: A route forgets its role check, or checks after it has
  already acted. **Mitigation**: every route declares who may call
  it in `src/policy/access-matrix.ts`, and `accessMatrixGate`
  enforces that before any handler runs; the server refuses to
  start with a route the matrix does not list
  ([ADR-0002](../architecture/ADR-0002-access-matrix.md)).
  `test/security/access-matrix.test.ts` calls every route as every
  role.
- **E-4**: A demoted or removed member keeps the power of an API key
  minted earlier. **Mitigation**: the effective role is the lower of
  the key's role and the current membership role, read on every
  request (`src/middleware/effective-role.ts`); a key without a
  membership is refused.
- **E-5**: An editor approves their own or a colleague's release.
  **Mitigation**: approving, signing, releasing and rolling back
  are approver or admin only (separation of duties), the creator's
  own vote blocks approval, and only votes of members who currently
  hold approver or admin count.
- **E-6**: A tenant admin reaches platform-wide settings.
  **Mitigation**: feature flags, organization creation and the
  red-team seed packs require a current admin of the operator
  organization (`platformOperatorCheck`).
- **E-7**: A capability precondition is a program the API server
  runs before each invocation, so whoever writes one executes code
  as the server's user: shell injection through the command line,
  reading the server's secrets from its environment, or a program
  of the attacker's choosing. **Mitigation**: only admins may
  create, change, switch or delete one, each change audited in the
  same transaction; it runs without a shell as an argv (a command
  line is split once, at write time, by a tokenizer that refuses
  shell syntax), with an environment built from nothing (no API
  key, vault key, JWT secret or database path), a throwaway
  working directory, no stdin, and its process group killed on
  timeout or past 64 KiB of output; and only programs the operator
  lists by absolute path in `PROMPTSHEON_PRECONDITION_EXECUTABLES`
  may run, none by default. With `PROMPTSHEON_PRECONDITION_USER`
  set, every precondition runs as that dedicated account, which the
  server proves usable at startup and refuses to start without
  (never root, never its own user). **Residual**: an allowed program
  runs with an admin-chosen argv and network access, and, without a
  dedicated account, with the server's filesystem access; so the
  operator must list only read-only checks (never a shell,
  interpreter, `env` or downloader). Network and syscall isolation
  (a container, network namespace or seccomp) is the deployment's
  job.

## Out of scope for promptsheon

- The customer's own cloud account / IAM.
- The LLM provider's security posture (covered by their SOC 2 +
  the `vendor-risk-questionnaire.md` we send them).
- Network-layer attacks between the customer and promptsheon
  (handled by the customer's reverse proxy + TLS).

## Update cadence

- Full STRIDE walk: once per major release.
- Spot-checks: every commit that touches auth, audit, vault,
  signing, or release governance.
- Spot-check: every change to `src/policy/access-matrix.ts` or a
  new table.
- Pen-test retrofit: after an external pen-test, if one is
  commissioned (`pen-test-plan.md`).
