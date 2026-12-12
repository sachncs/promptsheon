# Release readiness record

This record describes the strongest release state that can be verified without
an external LLM credential. It is intentionally not a certification or a
production-capacity claim.

## Verified on 2026-12-10

The following evidence was produced from the repository and hosted CI run
`48437936207` for commit `a76dd84`:

| Gate | Result | Evidence |
| --- | --- | --- |
| Workspace type-check (including server tests and the eval harness), frontend lint, knip | Pass | CI `48437936207` |
| Public site build, docs, claims, and inventory checks | Pass | CI `48437936207` |
| Software bill of materials validation | Pass | SPDX document with 1,170 packages |
| Server and shared package tests (1,637 server tests, recorded eval replays, recorded Anthropic HTTP cassettes) | Pass | CI `48437936207` |
| Mutation testing of cost caps, spend guard, outbound URL policy and suite gate | Pass, 90.07% (gate 85%) | CI `48437936207` |
| Production application build and built-server smoke test | Pass | CI `48437936207` |
| Credential-free browser journeys (every Playwright spec) | Pass | CI `48437936207` |
| Container build and readiness smoke check | Pass | CI `48437936207` |
| Credential-free reliability baselines | Pass | CI `48437936207` |
| Backup and restore drill | Pass at 1.4 million rows | `pnpm db:restore-drill` with 200,000 traces: 1,638 MiB, backup 2.4 s, restore 5.3 s, integrity `ok`, all 111 tables, 75 migrations and the audit chain identical; local arm64 storage, see [incident response](incident-response.md#restore-drill) |
| Worker crash | Pass | `worker-crash.test.ts` kills a worker process with SIGKILL in the middle of a job; another worker reclaims the expired lease and resumes from the checkpoints, re-running only the interrupted step |
| Queue load at 100,000 jobs, 64 organizations | Pass | 11,321 claims/s, p95 0.053 ms, exactly once; see [capacity](capacity.md) |
| LLM provider credential usage | Not used | Browser and execution checks run the production Claude client against exchanges recorded from the real API and replayed offline; recording and live evals are separate, manual jobs |

## Included in this release state

- Durable execution jobs with retries, cancellation, lease recovery, evidence,
  traces, evaluations, mutations, promotion governance, and rollback paths.
- Organization-scoped authentication and authorization, rate limits, payload
  validation, tenant isolation, quotas, and quota reservations.
- Content-addressed manifests and CAS verification, audit-chain verification,
  backup/restore tooling, and health/readiness endpoints.
- Frontend onboarding, control-plane workflows, responsive behavior, keyboard
  focus foundations, and named-control/accessibility checks.

## GA blockers and required evidence

These items are not proven by the credential-free gates above and must remain
open before an enterprise GA declaration:

1. External penetration testing, dependency vulnerability review, and formal
   compliance evidence (SOC 2, ISO 27001, HIPAA, or GDPR as applicable).
2. OIDC/SAML login flows, SCIM provisioning integration, team-scoped RBAC, and
   session lifecycle controls for enterprise identity providers. The SCIM
   endpoint now has an organization-bound token boundary, but that is not a
   substitute for the complete enterprise identity lifecycle.
3. Representative production load, soak, stress, provider-outage, worker-crash,
   and database-restart reports from the target deployment, and the restore
   drill run on its storage. The worker-crash, queue-load and restore checks
   above are local; they show the mechanisms work, not the deployment's
   numbers. The same holds for the local
   [load, soak and fault runs](load-soak-fault.md).
4. LLM-judge calibration against human labels: the labelling file in
   `packages/server/evals/labels` has no human verdicts yet, so judge
   agreement (TPR, TNR, Cohen's kappa) is unmeasured.
5. Provider-specific usage and cost reconciliation. Provider-native streaming
   is implemented for OpenAI-compatible and Anthropic event streams, while
   providers without native streaming use an explicit single-chunk fallback.
6. Deployment-managed signing for exported compliance evidence and a documented
   migration rollback procedure for the target hosting platform.
7. Browser compatibility, visual regression, and accessibility review beyond
   the credential-free Chromium foundation checks.

## Release decision

The current state is suitable for a credential-free development or controlled
pilot release. It is not sufficient evidence for an unrestricted enterprise
GA release until the blockers above have owners, test evidence, and explicit
risk acceptance.

## Reproduction commands

```bash
pnpm test
pnpm typecheck
pnpm --dir frontend lint
PROMPTSHEON_E2E_PORT=3022 \
PROMPTSHEON_E2E_BACKEND_PORT=8102 \
pnpm --dir frontend exec playwright test
bash scripts/build-sbom.sh
```
