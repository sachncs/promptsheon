# ADR-0002: One enforced access matrix for every route

- Status: accepted
- Date: 2026-12-13

## Context

Each route used to carry its own role check: `requireAdmin`, `adminOnly`,
`requireRole([...])` lists, a Cedar gate, or nothing beyond the global
viewer-write guard. Two leak sweeps in a row found the same class of defect,
a route whose check was missing, weaker than its siblings', or placed after a
lookup. Review kept finding them one at a time; nothing stopped the next one.

## Decision

`packages/server/src/policy/access-matrix.ts` states, for every registered
route, who may call it:

| Kind | Who |
| --- | --- |
| `public` | anyone, no credential (health, readiness, OpenAPI, audit verification) |
| `credential` | a caller holding a non-API-key secret the route verifies (SCIM token, webhook signature, replica ingest token) |
| `onboarding` | open until the install has an admin, then platform operators |
| `signedIn` | any authenticated caller |
| `operator` | a platform operator, for state shared by every organization |
| `members` | a member of the caller's organization holding one of the listed roles |

Role sets keep authoring apart from deciding: editors author what approvers
judge, so approval, publishing, signing and release moves list approvers and
admins, not editors.

- `accessMatrixGate` (`src/middleware/access-gate.ts`) enforces the matrix on
  every request after authentication and the organization context, before the
  route's own checks. A matched route missing from the matrix is refused.
- `requireClassifiedRoute` fails registration of any route the matrix does not
  list, so the server will not start with an unclassified route.
- `test/security/access-matrix.test.ts` boots every route behind the
  production access chain and calls each one as every role, a demoted admin,
  an operator and an anonymous caller; it also checks the matrix against the
  routes Fastify registers and against the requirements ledger's inventory.
- Route handlers keep their finer checks (ownership, Cedar resources, own
  record only); the matrix is the floor, not the only check.

## Consequences

- Adding a route means choosing its access in the matrix; forgetting is a
  startup failure, not a silent default.
- A role check that a handler forgets is still enforced by the gate.
- The matrix is one reviewable table; changing who may call a route is a
  one-line diff that the generated test exercises.
- The matrix decides who may reach a route, not which rows it returns:
  tenant scoping of data stays in the `*InOrg` repository methods and is
  checked separately by the tenant schema test.
