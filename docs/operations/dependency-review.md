# Dependency vulnerability review

Reviewed 2026-12-13 with `pnpm audit` (pnpm 11.23.0) over the whole workspace
lockfile: `packages/*`, `frontend`, `site` and `site/check` share one
`pnpm-lock.yaml`, so the root audit and the one run in `frontend/` report the
same findings. Production means `pnpm audit --prod`; development adds
devDependencies.

## Gate

CI runs `pnpm audit --prod --audit-level high` in the type-check job, so a
high or critical advisory in a production dependency fails the build.
Moderate and low advisories, and advisories in development-only
dependencies, are triaged here instead of failing CI. Re-run this review
when the gate fails, when a dependency is added, and before each release.

```bash
pnpm audit --prod --audit-level high   # the CI gate
pnpm audit                             # everything, for this review
```

## Before the review

18 advisories: 1 critical, 3 high, 12 moderate, 2 low.

## Fixed by upgrading

Each fix is an override in `pnpm-workspace.yaml` that sets a floor inside the
semver major the parent already asks for, so no parent runs a version it did
not declare support for. `@strands-agents/sdk` stays at 1.28.0 and
TypeScript at 7.

| Package | From | To | Advisories | Path |
| --- | --- | --- | --- | --- |
| `proxy-addr` | 2.0.7 | 2.0.8 | GHSA-jqcg-44mw-7w3h (critical) | `@strands-agents/sdk` > `express` |
| `body-parser` | 2.3.0 | 2.4.0 | GHSA-27r3-jxmh-p828 (high) | `@strands-agents/sdk` > `express` |
| `fast-uri` | 3.1.6 | 3.1.9 | GHSA-qw65-cvwx-89v3, GHSA-58mr-gqgx-xq4g (high); GHSA-hrr3-gc8f-f4qj, GHSA-w74x-v6f9-j3xg, GHSA-wjr9-j795-jxcr (moderate); GHSA-xhq7-xmqj-769h, GHSA-333x-w4r6-6crp (low) | `fastify` > `@fastify/ajv-compiler` > `ajv`; `frontend` > `@hookform/resolvers` > `ajv`; `@stryker-mutator/core` > `ajv` |
| `qs` | 6.15.1, 6.15.3 | 6.17.2 | GHSA-x5fp-wj9c-mxmx, GHSA-4mjr-xmp4-gh2g, GHSA-6pq8-jhm2-2vcw, GHSA-q8mj-m7cp-5q26 (moderate) | `@strands-agents/sdk` > `express`; `@stryker-mutator/core` > `typed-rest-client` |

Reachability, for the record: `express` (and with it `proxy-addr`,
`body-parser` and `qs`) is used by the Strands SDK only in its
`@strands-agents/sdk/a2a/express` entry point. The server imports the root
entry point, `models/anthropic`, `models/openai` and `telemetry`, and never
the A2A server, so these were not reachable; they were upgraded anyway
because the fix was free. `fast-uri` is reachable on the server through
Fastify's JSON-schema compiler. In the frontend, only `@hookform/resolvers/zod`
is imported, never its `ajv` resolver.

## Not fixed: documented as not reachable

| Package | Version | Advisories | Path | Why it stays |
| --- | --- | --- | --- | --- |
| `css-what` | 7.0.0 | GHSA-4x64-245j-54h4, GHSA-2xp8-p559-r942, GHSA-9j36-46c5-8qff (moderate) | `site` > `astro` > `svgo` > `css-select` | Fixed only in 8.1.0, a major `svgo` 4.1.0 (the latest) does not declare (`css-what ^7`, `css-select ^6`). `svgo` runs only at build time of the public documentation site, over SVGs committed to this repository; no user-supplied selector or SVG reaches it, and the site ships as static files. Revisit when `svgo` moves to `css-select` 7. |
| `minimatch` | 10.2.6 | GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4 (moderate) | `@stryker-mutator/core` (devDependency) | `@stryker-mutator/core` 10.1.1 (the latest) pins `~10.2.4`; the fix is in 11. Stryker runs only in CI mutation testing, over glob patterns from this repository's own config. Not in any production install. |

## After the review

`pnpm audit`: 5 moderate (the two rows above). `pnpm audit --prod`: 3
moderate (`css-what`, build-time only). No high or critical advisory remains.

## Verification

- `pnpm install` with the overrides; the lockfile changes only the four
  packages above.
- Server and test type checks, and the frontend type check.
- Server tests, including every Fastify route test (they exercise the JSON
  schema compiler that loads `fast-uri`) and the Strands-backed agent tests
  (recorded Claude exchanges; no live model calls).
