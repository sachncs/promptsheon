import { DocPage, DocNext, DocCurl } from '@/components/brand/doc-page';

export const metadata = {
  title: 'Release workflow · Promptsheon',
};

export default function ReleasesDoc() {
  return (
    <DocPage
      title="Release workflow"
      subtitle="Draft → review → approved → canary → active → rolled back. Maker-checker enforcement. Env overlays. Signed releases."
    >
      <h2>State machine</h2>
      <DocCurl
        cmd={`draft          -> open a release
review         -> submit; non-author approves
approved       -> approve with signature
canary         -> approve posts canary rule
active         -> promote out of canary
rolled_back    -> atomic rollback to a previous release`}
      />

      <h2>Env overlays</h2>
      <p>Per-environment patches merged over the base manifest at build, eval, and execution time:</p>
      <DocCurl cmd="PUT  /api/releases/:id/overlay?environment=staging" />
      <DocCurl cmd="GET /api/releases/:id/overlay?environment=staging" />

      <h2>Canary rules</h2>
      <p>A canary or active release carries one rule: a traffic percent, an optional evaluation window and an
        optional segment. Admins and approvers set it; each write replaces the whole rule, so a window or segment
        left out (or sent as <code>null</code>) is cleared. The write is audited as <code>release.canary_rule</code>.</p>
      <DocCurl
        cmd={`PUT /api/releases/:id/canary-rule
{ "percent": 10, "windowSeconds": 3600, "segmentExpr": "header.x-segment-cohort == \"beta\"" }`}
      />
      <p>A release that is not canary or active answers <code>409 INVALID_CANARY_STATE</code>. A bad body answers
        <code>422 VALIDATION_ERROR</code>; for a segment that does not parse, the issue on <code>segmentExpr</code> says
        what is wrong and at which character.</p>

      <h3>Routing</h3>
      <p>A run is requested by manifest hash. Its active release is picked first; then each canary of the same
        capability and environment whose segment matches the request may take it, with probability equal to its
        percent. A request outside the segment always runs on the active release, so the percent is a share of the
        segment&apos;s traffic, not of all traffic. A canary that takes a request runs its own manifest, and the run is
        recorded against the canary release and its capability version.</p>

      <h3>Segments</h3>
      <p>A segment is a declarative expression, parsed and never executed. It compares request attributes with
        double-quoted strings and combines the comparisons:</p>
      <DocCurl
        cmd={`attribute == "v"    attribute != "v"    attribute in ["a", "b"]
not x    x and y    x or y    ( x )

organization            the requesting organization's id
user                    the requesting member's id
environment             the environment the request named
header.x-segment-NAME   a request header named x-segment-NAME`}
      />
      <p>Only <code>x-segment-*</code> headers can be read, so credentials never take part in a match; send, for
        example, <code>X-Segment-Cohort: beta</code> with the run. An attribute the request lacks equals nothing:
        <code>==</code> and <code>in</code> are false and <code>!=</code> is true. Comparisons are exact and
        case-sensitive; <code>not</code> binds tighter than <code>and</code>, which binds tighter than <code>or</code>.
        An expression may hold 1000 characters, 16 levels of nesting and 100 values per list.</p>

      <h3>Evaluation window and evidence</h3>
      <p>The rollback monitor and scheduled rotation judge a canary only on evaluation runs of that canary release:
        runs the product made by executing the canary&apos;s own manifest. With <code>windowSeconds</code> set (1 second to
        30 days), only runs that finished within that many seconds count. When none did, nothing happens: the monitor
        reports <code>no_action</code> and rotation skips, each with the reason
        <code>no evaluation finished within the canary window</code>. Without a window the newest finished run decides,
        however old. The active release a canary is compared with is judged on its newest runs, whatever their age.</p>
      <p>Evaluation runs replay a dataset rather than sample live requests, so the segment chooses who is served by
        the canary but not which cases it is judged on.</p>

      <h2>Signed releases</h2>
      <p>Operator uploads an ed25519 public key. Signing uses the canonic private key off-box; the platform
        stores the detached signature on the merged commit. Verifier re-derives the payload and checks the
        signature.</p>
      <DocCurl cmd="GET /api/commits/:oid/verify" />

      <DocNext href="/docs/retention" label="Retention &amp; purge" />
    </DocPage>
  );
}
