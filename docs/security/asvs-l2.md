# OWASP ASVS 5.0 Level 2 — self-assessment

This is a chapter-by-chapter self-assessment of the Promptsheon server and
web app against OWASP ASVS 5.0 Level 2. It records what was checked, how,
and what is still open. It is **not** a certification: no external party
has reviewed it, and no external penetration test has been performed.
Requirements were assessed chapter by chapter against the code, not one
by one; a chapter marked "met" means no gap was found in the checks
listed, not that every L2 requirement was walked individually.

Last assessed: 2026-12-13, at the commit that adds this file.

## How it was checked

| Method | Scope | Result |
|---|---|---|
| Route-by-role matrix (`test/security/access-matrix.test.ts`) | Every registered API route, called as admin, approver, editor, viewer, a demoted admin, a platform operator, a tenant admin and no credential | Passes; fails across the board with the gate removed |
| Tenant schema check (`test/security/tenant-schema.test.ts`) | Every table classified; every SQL statement under `src` scanned for tenant tables queried without the organization | Passes; each remaining unscoped statement has a reviewed reason |
| Mutation testing (Stryker) on the access-control middleware | `access-gate`, `effective-role`, `agent-scope`, `admin`, `org-context` | Surviving mutants killed, or listed as equivalent in the commit that added the tests |
| Internal leak sweeps (three rounds of code reading with request sequences) | Object-level authorization, business logic, races, payload handling, secrets in responses | Findings fixed in the commits that cite them; see the changelog |
| semgrep 1.189 (`--metrics=off`) | 632 files under `packages/server/src` | 136 results: one (GCM tag length) fixed; 135 `direct-response-write` hits reviewed as false positives, because the API serves no HTML |
| OWASP ZAP API scan (`zap-api-scan.py`, authenticated as an admin, OpenAPI import) | 388 imported operations, 966 URLs | 119 rules passed; one warning, `X-Content-Type-Options` missing, fixed by the security headers |
| `pnpm audit --prod --audit-level high` in CI | Production dependencies | Fails the build on a high or critical advisory |

## Chapters

| Chapter | Status | Evidence and residual risk |
|---|---|---|
| V1 Encoding and sanitization | Met | Every query is a prepared statement with bound parameters (`better-sqlite3`); the API returns JSON or plain text only; user-supplied regular expressions are matched with a time bound. |
| V2 Validation and business logic | Met, review-dependent | Request bodies are validated with zod; release approval, merge requests and maker-checker rules are enforced on the server, with last-admin and onboarding guards. New business rules still rely on review and tests. |
| V3 Web frontend security | Met | `Content-Security-Policy`, `X-Frame-Options: DENY`, `nosniff` and `Referrer-Policy` on every page and API response, and `Permissions-Policy` on every page. The session cookie is `HttpOnly`, `SameSite=Lax` and `Secure` over TLS. Scripts still need `'unsafe-inline'`, because the App Router's bootstrap is inline and no nonce is issued. |
| V4 API and web service | Met | One access matrix for every route, and the server refuses to start with an unclassified one; errors are `{ error: { code, message } }` with no stack traces; request bodies are capped at 2 MiB (16 MiB for knowledge bundle imports). |
| V5 File handling | Met | The API accepts no file uploads to disk; content-addressed storage validates a hash before building a path. |
| V6 Authentication | Partial | API keys are 192-bit random values stored as SHA-256 hashes, optionally expiring; production refuses to start with authentication off. There is no password login, no multi-factor authentication and no single sign-on login (the OIDC routes only store settings). |
| V7 Session management | Met | The browser session is an API key in an `HttpOnly`, `SameSite=Lax` cookie lasting 7 days; revoking the key ends the session. |
| V8 Authorization | Met | Route access (matrix), object access (organization from membership, scoped queries, tenant schema check), effective role (the lower of the key's and the current membership's), separation of duties for approvals. |
| V9 Self-contained tokens | Met | Agent SVIDs are ed25519-signed, short-lived, revocable and limited to their scope's routes. |
| V10 OAuth and OIDC | Not applicable | No OAuth or OIDC flow is implemented. |
| V11 Cryptography | Met | AES-256-GCM with 12-byte IVs and 16-byte tags for the vault; data keys are wrapped under a master key from configuration, which production requires; ed25519 for releases, commits and SVIDs; `node:crypto` only. |
| V12 Secure communication | Delegated | The server speaks plain HTTP behind a TLS-terminating proxy, which owns TLS settings and HSTS. Outbound calls go through `src/security/outbound-url.ts`, which checks every redirect hop and pins DNS at connect time. |
| V13 Configuration | Met | Production refuses to start with authentication off, a short JWT secret, a missing vault master key, or SCIM configured without its token. |
| V14 Data protection | Partial | Tenant data is isolated by organization, secrets are encrypted and logs are redacted. Prompts and outputs are stored in plain text for replay, so the database file is sensitive and must be protected by the host. |
| V15 Secure coding and architecture | Met | TypeScript strict mode with no `any`; the access matrix and tenant schema check make the two most error-prone rules structural; dependency audit in CI. |
| V16 Security logging and error handling | Partial | A hash-linked audit chain records administrative and governance actions and is verifiable per organization; logs redact credentials; errors return no stack traces. Adding, re-roling and removing an organization member, changing a repository's settings (protections with old and new values) and writing an organization export (who, which organization, the file's SHA-256 and row counts, never its contents) are audited in the same transaction as the change (`test/admin-change-audit.test.ts`). Gaps: creating or renaming an organization and creating a team through the organization routes are not yet audited. |
| V17 WebRTC | Not applicable | Not used. |

## Known gaps

- No external penetration test, audit or certification.
- No multi-factor authentication or single sign-on login (V6).
- Load testing has been done only on a laptop, not on target hardware.
- TLS, HSTS and network controls are the deployment's responsibility (V12).
