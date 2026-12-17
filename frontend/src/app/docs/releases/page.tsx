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
review         -> send to review; approvers vote, the release is evaluated and signed
approved       -> an approver or admin approves once every promotion check is met
canary         -> start the canary
active         -> promote out of canary
rolled_back    -> atomic rollback to a previous release`}
      />

      <h2>Promotion checks</h2>
      <p>A release moves to <code>approved</code>, <code>canary</code> or <code>active</code> only when every check is met:
        two approve votes from current approvers or admins other than its maker (the maker&apos;s own approve vote blocks it),
        a passing evaluation of every dataset of its capability by the product&apos;s own runs, and a verified operator
        signature. Votes never move a release by themselves: once the checks are met, an approver or admin moves it with
        <code>POST /api/releases/:id/transition</code> <code>{"{ \"to\": \"approved\" }"}</code> (the console&apos;s
        <em>Approve release</em>), then starts the canary. The server judges the checks again on every move.</p>
      <DocCurl cmd="GET /api/releases/:id/promotion-checks" />
      <p>It answers each check (<code>approvals.counted</code> of <code>approvals.required</code>, <code>evaluation.met</code>,
        <code>signature.met</code>) and <code>blockedBy</code>, the refusal a move would give now, or <code>null</code> when
        none would. Any member may read it.</p>

      <h2>Env overlays</h2>
      <p>Per-environment patches merged over the base manifest at build, eval, and execution time:</p>
      <DocCurl cmd="PUT  /api/releases/:id/overlay?environment=staging" />
      <DocCurl cmd="GET /api/releases/:id/overlay?environment=staging" />

      <h2>Canary rules</h2>
      <p>A canary or active release carries one rule: a traffic percent, an optional evaluation window, an
        optional segment and an optional live sample rate. Admins and approvers set it; each write replaces the whole rule, so a window or segment
        left out (or sent as <code>null</code>) is cleared. The write is audited as <code>release.canary_rule</code>.</p>
      <DocCurl
        cmd={`PUT /api/releases/:id/canary-rule
{ "percent": 10, "windowSeconds": 3600, "segmentExpr": "header.x-segment-cohort == \"beta\"", "liveSampleRate": 0.05 }`}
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
        the canary but not which cases it is judged on. Live traffic covers that.</p>

      <h3>Live traffic</h3>
      <p>While a release is a canary, a share of its live runs (<code>liveSampleRate</code>, 0 to 1; default 0.05, 0
        turns it off) is scored with the release&apos;s scorers, and so is the same share of the active release&apos;s runs
        for requests inside the canary&apos;s segment. A run is sampled by a hash of its execution id, so the choice is
        repeatable. A sampled run is compared with a dataset case of the capability whose inputs equal the run&apos;s; a
        deterministic scorer with no such case leaves the run unscored, and a judged scorer judges it without a
        reference. A run that failed scores a fail. Judged scores are model calls on the cost ledger and respect the
        cost caps.</p>
      <p>The rollback monitor compares the two within the window, after the canary&apos;s evaluation runs:</p>
      <ul>
        <li>A failing evaluation, or one regressed from the active release, decides first, as before.</li>
        <li>Otherwise, with at least 10 scored stable runs and one scored canary run, the stable pass rate (smoothed as
          <code>(passed + 1) / (scored + 2)</code>) is the baseline, and the canary&apos;s pass/fail outcomes run through the
          same sequential test as evaluations (alpha 0.05, beta 0.1, a 0.1 drop). <code>regressed</code> rolls the canary
          back; <code>healthy</code> and <code>continue</code> leave it serving. Unscored and errored samples are counted
          but not tested.</li>
        <li>Rollback is never gated by autonomy and still counts toward the daily autonomy cap; scheduled rotation
          skips a canary that regressed on live traffic and leaves the rollback to the monitor.</li>
      </ul>
      <DocCurl cmd="GET /api/releases/:id/canary-live" />
      <p>answers the comparison the monitor reads: each side&apos;s scored, passed, errored and unscored samples and
        their cost, the baseline, the decision and its evidence. The Canary tab of a release shows it with the sample
        rate.</p>

      <h2>Signed releases</h2>
      <p>An admin uploads the operator&apos;s Ed25519 public key under Settings › Signing keys; the private key stays
        off-box. Ask the server what to sign at a moment of your choosing (default: now):</p>
      <DocCurl cmd="GET /api/releases/:id/signing-payload?signedAt=2026-12-14T10:11:12.345Z" />
      <p>It answers the <code>message</code> (release id, manifest hash and <code>signedAt</code> joined by U+001F), its
        SHA-256 digest (<code>digestBase64</code>, <code>digestHex</code>) and the <code>signedAt</code> to send back. Sign
        the digest bytes, for example with OpenSSL 3:</p>
      <DocCurl
        cmd={`printf '%s' "$DIGEST_BASE64" | openssl base64 -d -A > release.digest
openssl pkeyutl -sign -inkey operator-key.pem -rawin -in release.digest | openssl base64 -A`}
      />
      <p>Then post the signature with the same <code>signedAt</code>; a signature made at any other time fails
        verification (<code>422 BAD_SIGNATURE</code>). The console&apos;s Sign release dialog shows the payload and these
        commands.</p>
      <DocCurl
        cmd={`POST /api/releases/:id/sign
{ "keyId": "<signing key id>", "signature": "<base64>", "signedAt": "2026-12-14T10:11:12.345Z" }`}
      />

      <DocNext href="/docs/retention" label="Retention &amp; purge" />
    </DocPage>
  );
}
