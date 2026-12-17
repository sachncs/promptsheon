# Console task walks, 2026-12-14

Eight jobs a new user would come to the console for, each walked in a browser
the way a newcomer would do it. Each walk is a Playwright script in
`frontend/tests/ux-walks/`. It starts on a normal page and moves only through
what is on screen: sidebar, buttons, links and forms. The API was used only
to seed what the user would already have before starting (named under each
task), or to get past a point the console cannot get past, so the next part
of the task could still be watched. Every such shortcut is listed under the
task.

- Run with `PROMPTSHEON_E2E_BROWSER=chromium env -u ANTHROPIC_API_KEY -u OPENAI_API_KEY npx playwright test --config playwright.ux-walks.config.ts`
  from `frontend/`. Fresh e2e servers (Next.js dev, Fastify, a fresh SQLite database).
- Model calls went to the recorded-Claude replay server only. No live model was called and no API key was set.
- Chromium only, 1280×800 viewport. axe-core with the WCAG 2.0/2.1/2.2 A and AA tags ran on every page the walks visited. Its results were recorded and did not fail the walks.
- Screenshots: `/private/tmp/claude-501/s/642255688390/scratchpad/ux/` (names below). The per-task JSON logs (`task-N.json`) are in the same folder. They hold every step, note, API error, console error, toast and axe result.

## Summary

| # | Task | Result | Steps | Time | Where it broke |
|---|------|--------|------:|-----:|----------------|
| 1 | Connect Claude, create workspace and project | Completed with friction | 18 | 9 s | — |
| 2 | Build a first agent from an intent and run it | **Failed** | 37 | 42 s | Running the built agent needs a model reply that was never recorded (a limit of the test setup, not a product bug). Output, cost and trace were checked on a recorded editor template instead |
| 3 | Dataset with a sealed case, eval suite, find the failing case | **Failed** | 38 | 35 s | Datasets and capability evaluations can only be reached by typing their URL. Sealing cannot be set in the console |
| 4 | Release with canary, second-person approval, promote | **Failed** | 44 | 106 s* | Release evaluation can never pass for an agent that answers in plain text. After approvals the release stays "In review" and the console has no way to move it on |
| 5 | Change a prompt on a branch, commit, open MR | **Failed** | 12 | 4 s | The merge request shows no diff |
| 6 | Reviewer approves and merges; author checks main | Completed with friction | 10 | 4 s | — (the reviewer approves without seeing the change) |
| 7 | From a cost alert or spike, find the expensive span | **Failed** | 6 | 52 s* | A firing alert is shown nowhere in the navigation, and Cost & analytics always errors. The span was found through Traces instead |
| 8 | Find a regressed release in the audit log, roll back, confirm | Completed with friction | 12 | 18 s | — |

\* Times are wall-clock times of an automated walk, so they measure how many steps a task takes, not how fast a person would be. Task 4 includes up to 60 s of waiting for the evaluation. Task 7 includes waiting for the spend alert to fire (it is checked once a minute).

Two of eight tasks could not be done through the UI at all past one point (4 and 7). Three more failed at a hard stop (2: test setup; 3 and 5: product). The 6 blockers below are all in the product. The seventh blocker found (task 2) was caused by the test recordings, not the product.

## Findings, ranked

Severity: **blocker** = the task cannot be finished in the console; **major** = it can, but a person would likely get stuck, give up or get a wrong result; **minor** = slows down or confuses; **polish** = wording or presentation.

### Blockers

**B1. A release evaluation can never pass for an agent that answers in plain text**
- Task 4 (also seen in task 3). Where: `/app/capabilities/:id/eval` › Evaluate release, then `/app/eval/:runId`.
- What happened: the recorded agent answered `Paris`. The dataset case expected the JSON string `"Paris"`. The case failed with "actual output does not match expected output". The deterministic scorer turns the expected value into JSON (giving `"Paris"`, with quotes) and compares that with the raw answer text (`Paris`), so they never match. An expected value that is not JSON (bare `Paris`) is rejected with "evaluation case expected value is not valid JSON". In task 3, writing `{"output":"Paris"}`, as the "Expected (JSON)" label suggests, failed the same way.
- Why it matters: "Passing evaluation" is a required promotion check, so no release of a plain-text agent can ever be promoted. Every correctly written case also looks like a real failure.
- Direction: compare text with text (decode a JSON-string expected value first), and show expected next to actual on the failing case.
- Screenshot: `task4-03-error.png`, `task3-07-misleading.png`.

**B2. With all checks green, the release stays "In review" and the console has no next step**
- Task 4. Where: `/app/releases/:id` after two approvals, a passing evaluation and a valid signature.
- What happened: Promotion checks read "Distinct approvals 2/2 · Passing evaluation passed · Operator signature valid". The status stayed `review`. The only buttons were Open approvals (which goes back to the vote page), Canary 10%, Roll back and Replace signature. Votes do not move the release to `approved`, and the page only offers "Start canary" once the status is `approved`. The walk had to move it to `approved` through the API. After that, Start canary → Activate worked in the UI.
- Why it matters: the maker cannot promote a release that has met every check.
- Direction: move the release to Approved once its checks pass, or add an "Approve release" action once they are met.
- Screenshot: `task4-07-dead-end.png`.

**B3. A capability's datasets, evaluations and runs are reachable only by typing their URL**
- Tasks 3, 4 (and 2 for runs). Where: `/app/capabilities/:id` (Overview, Versions, Graph and Releases tabs).
- What happened: `/app/capabilities/:id/datasets` and `/app/capabilities/:id/eval` are linked from nowhere in the console. `/app/capabilities/:id/executions` is linked only from an intent page. The release page has no "Evaluate" action either. Its evaluation can only be started from the eval page.
- Why it matters: without being told the URL, a person cannot create a dataset, evaluate a release (a promotion requirement), or see an agent's runs.
- Direction: give the capability page Runs, Datasets, Evaluations and Releases sections, and add "Evaluate" to the release page.
- Screenshot: `task3-01-missing-affordance.png`, `task2-11-missing-affordance.png`.

**B4. Merge requests show no diff**
- Tasks 5 and 6. Where: `/app/merge-requests/:id`.
- What happened: the page shows title, branches, the author as a UUID, a description ("Changes prompts/city-namer.md on change/capital-only."), comments, the approval count and Merge, but not the old or new text of the file. The reviewer in task 6 approved and merged without being shown the change.
- Why it matters: code review without a diff is only a formality, and "done when the MR shows the diff" cannot be met.
- Direction: show the changed files as a line diff against the target branch.
- Screenshot: `task5-03-missing-affordance.png`.

**B5. Cost & analytics never loads**
- Task 7. Where: Settings › Cost & analytics (`/app/admin/cost`).
- What happened: "Unable to load this view: organization not found". "Try again" fails the same way. The page calls `GET /api/analytics/cost` with `organizationId` set to the first workspace's id, and the server returns 404.
- Why it matters: the only page for spotting a cost spike is broken for every organisation.
- Direction: query cost by the session's organisation id.
- Screenshot: `task7-02-error.png`.

**B6. A firing spend alert is shown nowhere in the console's navigation**
- Task 7. Where: `/app` (control plane) and the sidebar.
- What happened: a `spend-burn` rule was firing (checked by API before the walk). The control plane does not mention it, no badge or toast appears, and no sidebar entry leads to `/app/alerts/active` or `/app/alerts/rules`. Those pages exist but can only be reached by URL.
- Why it matters: an alert nobody can see alerts no one, and the task "start from the cost alert" has no starting point.
- Direction: add Alerts to the navigation with a firing count, and show firing alerts on the control plane.
- Screenshot: `task7-01-missing-affordance.png`.

### Major

**M1. The Sign release dialog never shows what to sign** (task 4, `/app/releases/:id` › Sign release). It asks for a "base64 signature" of "the release message" but does not show the message, the manifest hash or the exact timestamp. "Signed at" shows minutes, while the signed value carries seconds and milliseconds. The message format (SHA-256 of release id, manifest hash and timestamp joined by U+001F) appears only in the server source. The registered key's id is also not shown in full in the keys table (the walk read it through the API). Direction: show the exact digest to sign, with a copy button and a one-line CLI example, and a copyable key id. `task4-04-missing-affordance.png`.

**M2. Approvers vote on something they cannot inspect** (task 4, `/app/approvals/:releaseId`). The page asks for a vote on "Release v1". It does not name the capability, show a diff against the active release, show the evaluation result, or link to the release. Votes show no toast. Direction: show the capability, the change and the check status next to the vote. `task4-05-missing-affordance.png`.

**M3. Promotion checks are discovered one at a time, after the release is created** (task 4, `/app/releases/:id` › Promotion checks). Promotion needs two approvers other than the maker, a passing evaluation of every dataset of the capability, and an Ed25519 operator signature with a key uploaded under Settings › Signing keys. None of this is mentioned when creating the release. Direction: list the checks with one action per check on the release page. `task4-02-misleading.png`.

**M4. Capabilities and repositories are two version systems with no link between them** (tasks 5–6, `/app/capabilities/:id` and `/app/repos/:id`). The capability has versions but no branch or repository. The repository holds files that belong to no capability. In task 6 the merged prompt was on main, but the City namer capability still runs its own manifest prompt. Direction: link a capability to a repository path (or drop one system) and show the link on both pages. `task5-01-misleading.png`.

**M5. Creating an eval suite appears to do nothing** (task 3, `/app/eval/suites` › Create suite). There is no new row, toast or error, and the form keeps its values. The server had created the suite (201), and it shows up after a reload. The client looks for the suite at the top level of the response, but the server returns it wrapped as `{suite}`, so the client treats the create as failed and shows nothing. Direction: read the response shape the server sends, and show this form's errors. `task3-06-error.png`.

**M6. Added dataset cases are never listed** (task 3, `/app/capabilities/:id/datasets`). After two "Case added" toasts the page shows no case, no count and no way to view, edit or delete one. Inputs and Expected must be typed as raw JSON with no hint of the shape. Direction: list the cases under the dataset, with edit and delete. `task3-04-missing-affordance.png`.

**M7. The console cannot create a sealed dataset or hold out a case** (task 3, dataset create and add-case forms). There is no sealed or held-out control, and the create-dataset API has no such field. A sealed dataset exists only when an intent build makes one ("Intent vN sealed test cases"). The withholding itself works: a non-admin (editor) opening that sealed run saw "Results withheld", and `/api/eval-runs/:id/results` returned 403. Direction: offer "Sealed (admins only)" when creating a dataset, and say what it hides from whom. `task3-03-missing-affordance.png`.

**M8. Eval suites are not tied to a dataset or to the agent** (task 3, `/app/eval/suites` and `/app/eval/suites/:id`). A suite takes a capability, thresholds and one regex. "Run" grades trial JSON the person pastes (`[{"caseId":"sample","output":"hello world"}]`), so the dataset just built cannot be run through a suite. Direction: let a suite pick a dataset and run the agent on it, or rename it to make clear it grades pasted outputs. `task3-05-misleading.png`.

**M9. "New eval run" leads in a loop with no exit** (task 3, `/app/eval`). "New eval run" and the empty state's "Open a release" both go to the capability registry, and capability pages do not link to evaluation (B3). Direction: send it to a form that picks capability, release and dataset. `task3-02-dead-end.png`.

**M10. The trace does not show what the agent answered, and trace and run do not link to each other** (task 2, `/app/traces/:id`). Duration, tokens, cost and four spans are shown, but spans do not expand, every evidence record is "redacted payload", and the executionId is cut off and not linked. The run page (`/app/executions/:id`) holds the output but links neither to its trace nor to its capability, and its back link says "Back to releases". Direction: link trace and run to each other and show each span's output. `task2-10-missing-affordance.png`, `task2-12-dead-end.png`.

**M11. Run preview cannot take input** (task 2, `/app/editor/:hash` › Run preview). It always sends "Summarize this customer support request and identify its urgency.", whatever the agent is for. On a support-triage template, the agent's answer said no message was provided. Direction: ask for the input, prefilled from an accepted example. `task2-06-missing-affordance.png`.

**M12. The console never says the model provider is connected** (task 1, `/app/settings`). After onboarding ("Connected · 24 ms · claude-haiku-5-5"), Settings shows "LLM provider" and "LLM model" as free-text boxes with no status and no re-test button. The key appears as a raw `vault://…` reference next to an empty `llm.anthropic.api_key_ref`. Direction: add a provider card with status, Test connection and Replace key. `task1-06-missing-affordance.png`.

**M13. An alert links to nothing, although the page says it does** (task 7, `/app/alerts/active`, reached by URL). The page says "root-cause from the linked run or audit row", but the firing alert ("Model spend $0.0001 of model spend in the last 3600s") has no links. Direction: link a spend alert to the most expensive runs in its window. `task7-06-dead-end.png`.

**M14. Audit-log rows cannot be read without looking ids up** (task 8, `/app/audit`). Rows read `release.active release/d82370b3-8ed… 01671381-9a57-…` and do not say which capability, version or environment, or who acted. Finding the regressed release meant opening rows one by one. Direction: show the capability name, version, environment and the actor's name. `task8-01-jargon.png`.

**M15. An audit entry has no link to what it records** (task 8, `/app/audit` › entry drawer). The drawer shows hashes and the payload. Its only link, "Run chain verification", opens raw JSON in a new tab. To roll back, the person has to find the release again under Release › Releases. Direction: link each entry to its release, capability or run. `task8-02-dead-end.png`.

**M16. List rows open only on mouse click** (task 6, `/app/merge-requests`, also `/app/eval` and `/app/eval/suites`). Rows have no tabindex, and titles are plain text, not links. axe does not catch this. Keyboard and screen-reader users cannot open a merge request, eval run or suite from its list. Direction: make the title cell a link. `task6-01-accessibility.png`.

### Minor

| # | Task | Where | What happened | Direction | Screenshot |
|---|------|-------|---------------|-----------|------------|
| m1 | 1 | Onboarding finish → `/app` | Onboarding ends on "Workspace ready." and promises to "land in a workspace", but the control plane then says "No workspace yet". | Create the first workspace and project during onboarding, or change the wording. | `task1-02-misleading.png` |
| m2 | 1 | `/app/projects/:id/capabilities` header | The project page is headed "Capabilities" and does not name the project or workspace. There is no breadcrumb. | Name the project and workspace, and add a breadcrumb. | `task1-04-missing-affordance.png` |
| m3 | 1 | Sidebar | No entry leads to projects. Workspaces is under Settings. A project is four clicks away. | Put workspaces and projects in the main navigation. | `task1-05-missing-affordance.png` |
| m4 | 2 | `/app` welcome panel | The three-step setup sends a newcomer to the DAG editor ("compile it into an immutable manifest") and never mentions Intents, the guided way to build an agent. | Lead with "Describe the agent you want". | `task2-01-jargon.png` |
| m5 | 2 | `/app/intents/:id` Examples › Accept; Versions | Each accepted example creates a new intent version ("Version 8" after one draft). The Versions list repeats each example's full JSON. | Fold reviews into the version being confirmed, and show short labels. | `task2-03-misleading.png` |
| m6 | 2 | `/app/intents/:id` Run a task › Outcome | A failed model call is shown as the provider's raw JSON error, including a server path, and every criterion is listed as "Not met · … not verified". | Explain the error in one sentence, and show unchecked criteria as "not checked". | `task2-05-error.png` |
| m7 | 2 | After Run preview | The preview ends on the org-wide Traces list instead of the run just made. | Open the run. | `task2-09-missing-affordance.png` |
| m8 | 3 | `/app/eval/:runId` per-case results | Cases are named by UUID or "Case N". Actual is shown without the case's input, expected value or description. | Show input, expected and description next to Actual. | `task3-08-missing-affordance.png` |
| m9 | 3 | `/app/eval` runs table | Release and dataset are shown as raw UUIDs, with no sealed marker. | Show names and mark sealed datasets. | `task3-09-jargon.png` |
| m10 | 4 | `/app/releases/:id` title | The title is the capability UUID plus "v1", not its name. (The releases list shows the name.) | Use the capability name. | `task4-01-jargon.png` |
| m11 | 4, 8 | `/app/releases/:id` Audit tab | After Start canary, Activate or Roll back, the tab keeps its old entries until the page is reloaded. In task 8 the rollback entry appeared only after a reload. | Refresh audit entries after each transition. | `task8-04-misleading.png` |
| m12 | 4 | `/app/releases/:id` Audit tab | Actors are shown as user UUIDs and actions as codes. The two approvers' votes are not on the tab: only `release.approved` by the maker appears. | Show names, readable actions and each vote. | `task4-08-jargon.png` |
| m13 | 5 | `/app/repos/:id` file view | The file opens in a dialog that says "Edit by staging a new version of this file on the left" while covering that form. There is no Edit button, so the path must be retyped and the whole content pasted. | Add "Edit this file" that fills in the commit form. | `task5-02-missing-affordance.png` |
| m14 | 7 | `/app/traces` Recent runs | Runs are named `manifest:<12 hex>`, not by capability, and cannot be sorted or filtered by cost. | Name runs by capability and version, and sort by cost. | `task7-04-jargon.png` |
| m15 | 7 | `/app/traces/:id` Span tree | All four spans show $0.0002 (rounded to four decimals) although their tokens differ (359, 567, 643, 588). The expensive span (643 tokens) can only be told apart by reading token counts. | Show cost precisely or as a share of the run, and mark the most expensive span. | `task7-05-missing-affordance.png` |
| m16 | 8 | `/app/releases/:id` Roll back dialog | The dialog says it reverts "to the most recent active release" without naming that release, and does not ask for a reason. (Rollback itself worked: toast "Rolled back", v1 became active again, `release.rollback` was written to the audit log.) | Name the release that will take over, and ask for a reason. | `task8-03-missing-affordance.png` |

### Polish

| # | Task | Where | What happened | Screenshot |
|---|------|-------|---------------|------------|
| p1 | 1 | Onboarding step 2 | The step headed "Your workspace" creates the admin and the organisation, not a workspace. | `task1-01-misleading.png` |
| p2 | 1 | `/app/workspaces` New workspace | A free-text "Organisation label" field sits next to the name, although the admin is already in an organisation. Left empty, it shows "—". | `task1-03-jargon.png` |
| p3 | 1 | `/app/settings` | The page describes itself in implementation terms ("Zod-validated API") and lists raw keys such as `otl.sample_ratio`. | `task1-07-jargon.png` |
| p4 | 2 | `/app/traces` COST (7D) tile | It is captioned "per execution, raw-string SHA256 cost". | `task2-08-jargon.png` |
| p5 | 2 | `/app/executions/:id` COST tile | "$0.0007 micros / 1,000,000". Outputs are raw JSON, with costUsd to 16 decimals. | `task2-13-jargon.png` |
| p6 | 5 | `/app/merge-requests/:id` subtitle | The author is shown as a user UUID. | `task5-04-jargon.png` |

## Accessibility (axe-core, WCAG 2.2 AA tags)

The axe scans found no critical violations. The serious ones:

| Rule | Where | Nodes | Screenshot |
|------|-------|------:|------------|
| `color-contrast` | Warning/success status pills (`.bg-warning/15.text-warning`, `.bg-success/20`, `.ring-inset`) on the intent draft, approval vote page, merge request and approved merge request | 1–2 per page | `task2-02-axe-intent-draft.png`, `task4-06-axe-approval-vote-page.png`, `task5-05-axe-merge-request.png`, `task6-02-axe-merge-request-approved.png` |
| `target-size` | "Copy hash" buttons on `/app/traces` and `/app/releases` | 2–6 | `task2-07-axe-after-run-preview.png`, `task7-03-axe-traces.png` |
| `nested-interactive` | Release cards on `/app/releases` (a button inside a button). The same spot logs a React hydration error in the console: "`<button>` cannot be a descendant of `<button>`" | 2 | `task4-00-axe-releases-list.png` |

Not caught by axe: list rows that only open on mouse click (M16).

During all eight walks, the browser logged only two other kinds of errors: the hydration error above, and the 404 behind B5. The only API errors were that 404 and an expected 403 (a non-admin opening sealed results).

## What the walks could not evaluate

- **The intent-built agent's own run (task 2).** Its first model call has no recorded Claude reply, so the replay server returned 501 and no live model was called. The failure screen itself was evaluated (m6). Output, cost and trace were evaluated on the editor's "Customer support triage" template, which does have recordings. Recording one run of the intent-built Review tagger would let this journey be walked end to end.
- **Real answers to the intent questions.** The walk can only type the recorded request and answer ("Yes, assume that."). How hard the eight clarifying questions are for a real person to answer was not judged.
- **The rest of task 4 past B1 and B2.** To see the steps after them, the walk marked the release's evaluation as passed directly in the e2e database, and moved the release to `approved` through the API. The signature was made outside the console with a test key, as an operator's signing tool would. Start canary, Activate and the audit tab were then walked in the UI.
- **A real regression (task 8).** The "regressed" v2 was set up through the API (the same recorded agent, taken through every check). No metric showed a regression. The walk checked finding, rolling back and confirming, not detecting the regression.
- **A real second person.** The approvers (Ada, Ben) and the non-admin (Eli) were signed in with seeded sessions using API keys made for them, not through a sign-in page or invitation email. Invitations and inboxes were not walked.
- **Wall-clock times.** These are timings of an automated walk, not of a person. They show relative effort, not how long a person would take.
- **Production build, other browsers, other viewports, screen readers.** Walks ran on the Next.js dev server, Chromium only, at 1280×800. Keyboard use was checked only for list rows.
- **How things behave with lots of data.** The walks ran on a fresh database with a handful of rows. How lists, audit and traces behave with real volume was not seen.

## Files

- `frontend/playwright.ux-walks.config.ts`: a separate Playwright config (`testDir: ./tests/ux-walks`, `testMatch: task-N-*.walk.ts`, one worker). It reuses `playwright.shared.ts` for browsers and the e2e web servers.
- `frontend/tests/ux-walks/task-{1..8}-*.walk.ts`: one walk per task.
- `frontend/tests/ux-walks/helpers/`: `walk.ts` (step, finding, screenshot, axe and JSON recording), `org.ts` (organisation, members, repository preconditions) and `release.ts` (releasable capability, operator key, API-only promotion used as a precondition).

The walks are not part of the normal e2e run. `playwright.config.ts` only looks in `./tests/e2e`, and the visual config only in `./tests/visual`. No `package.json` script runs the walks config, and CI does not call it.

## Re-walk after fixes (2026-12-16)

After the fixes in ecff7a04..15a34ad0, the eight walks were run again on fresh e2e servers. Same setup as above: recorded-Claude replays only, no API key set, Chromium at 1280×800. The scripts were first brought up to date with the console as it is now. They still move only through what is on screen. They now follow the capability section bar, the "New eval run" capability picker, release cards as links, the Sign release dialog's digest and key picker, "Approve release", the merge request's Changes panel (which loads after the page) and the firing-alerts notice. A step is still recorded as broken only when the console lacks the affordance. The checks were not relaxed. Shortcuts that went away with the fixes were removed: typing the datasets, eval and run URLs, signing outside the console with a reconstructed message, moving the release to approved through the API, and editing the evaluation result in the database.

- Screenshots and per-task JSON: `/private/tmp/claude-501/s/642255688390/scratchpad/ux4/` (screenshot names below are in that folder).
- axe found **no WCAG 2.2 A/AA violations** in any of the 52 scans. The browser logged no hydration errors, and no API calls failed except the two expected 403s (a non-admin opening sealed cases and sealed results).

### Before and after

| # | Task | Before (2026-12-14) | After (2026-12-16) | Steps / time after | What broke, after |
|---|------|---------------------|--------------------|-------------------:|-------------------|
| 1 | Connect Claude, workspace, project | Completed with friction | Completed with friction | 18 / 10 s | — (same seven findings) |
| 2 | First agent from an intent, run it | **Failed** (recording) | **Failed** (recording) | 38 / 45 s | Same test-setup limit: the built agent's model call is not recorded (see below). Run, trace and capability now link to each other |
| 3 | Dataset with a sealed case, suite, failing case | **Failed** | Completed with friction | 42 / 15 s | — . Everything was done in the console: a sealed dataset, the listed cases, a suite, the failing case found, "Cases hidden" and "Results withheld" for the non-admin |
| 4 | Release with canary, approval, promote | **Failed** | Completed with friction | 48 / 42 s | — . The evaluation passed in the UI, the signature was made from the digest the dialog shows, and "Approve release" moved the release on to canary and active |
| 5 | Prompt change on a branch, MR | **Failed** | Completed with friction | 12 / 4 s | — . The MR shows the file-by-file diff |
| 6 | Review and merge, confirm main | Completed with friction | Completed | 10 / 4 s | — . The reviewer sees the diff before approving, and list rows open from the keyboard |
| 7 | From a cost alert, find the expensive span | **Failed** | Completed with friction | 6 / 70 s* | — . Started from the control plane's "1 alert firing" notice. Cost & analytics loads but is empty (N1) |
| 8 | Regressed release in the audit log, roll back | Completed with friction | Completed | 8 / 9 s | — |

\* Includes waiting for the spend alert to fire, as before.

Five tasks failed before and one fails now. That one (task 2) is the recording gap, not the product. No task needs an API or database shortcut to get past a product blocker any more. One lookup shortcut is left: task 3 reads the sealed dataset's id through the API to pick its run out of `/app/eval`, which names datasets only by UUID (m9).

### Original findings: resolved

- **B1** Plain-text answers pass. In task 3 the case expecting `Paris` passed and the one expecting `Lyon` failed. In task 4 the release's evaluation passed at 100%.
- **B2** "Approve release" appears once every promotion check is met ("Every promotion check is met."), and moves the release to approved. Start canary and Activate followed.
- **B3** (capability side) Every capability page has a section bar (Overview, Runs, Datasets, Evaluations, Releases, Preconditions, Self-evolve). Datasets, evaluations and runs were all reached through it. The release-page side is still open (see R1).
- **B4** The merge request shows "Changes" with each file's line diff against the target branch, loaded a moment after the page.
- **B5** Cost & analytics loads. Its content is wrong, though (N1).
- **B6** The sidebar shows the firing count ("Overview 1", "Alerts 1 alert firing"). The control plane shows "1 alert firing" with the alert and its links.
- **M1** The sign dialog shows the manifest hash, the exact signing time, the message (␟-separated), the base64 digest, OpenSSL and Node.js commands, and a picker of registered keys. The signature made from the shown digest was accepted.
- **M2** The approval page names the capability. It shows the promotion checks, the release's evaluation runs and a manifest diff, and links to the release and the capability. Votes now show a toast ("Approval recorded · 2 counted approval(s) so far").
- **M5** Creating a suite shows the row and a toast ("Suite capitals created").
- **M6** The cases of a dataset are listed (seq, inputs, expected, description, Remove).
- **M7** "Sealed (admins only)" can be set on dataset create, and sealed datasets carry a badge. The non-admin saw "Cases hidden" on the dataset and "Results withheld" on its run.
- **M9** "New eval run" opens a capability picker and continues to that capability's Evaluations page.
- **M10** The trace shows each node's answer and links "Open run". The run page links "Open trace" and "Open capability", and goes back to the capability's runs.
- **M14** Audit rows read "Release active · Rollback finder v2 · prod · Dana Admin".
- **M15** The audit drawer links "Open release" and "Open capability". Task 8 reached the release from it.
- **M16** The merge request, eval run and suite lists have a title link, and audit actions are buttons. Task 6's keyboard check passed.
- **m11** The release's Audit tab showed `release.rollback` without a reload.
- **p5** The run page's cost tile now reads in dollars, with no "micros" caption.
- **Accessibility** The `color-contrast`, `target-size` and `nested-interactive` violations are gone, and so is the hydration error that came with the nested buttons.

### Original findings: still open

| # | Task | Where | Now | Screenshot |
|---|------|-------|-----|------------|
| R1 (B3/M3 rest) **major** | 4 | `/app/releases/:id` Promotion checks | The release lists "Passing evaluation: required" but has no Evaluate action and no link to the capability: its title is still the capability UUID. The walk reached the evaluation through Quality › Eval runs › New eval run. | `task4-02-missing-affordance.png` |
| M4 | 5, 6 | `/app/capabilities/:id`, `/app/repos/:id` | Capability and repository are still unlinked. The merged prompt does not reach the agent. | `task5-01-misleading.png` |
| M8 | 3 | `/app/eval/suites` | A suite still grades pasted trial JSON and cannot run a dataset. | `task3-01-misleading.png` |
| M11 | 2 | `/app/editor/:hash` Run preview | Still sends a fixed input. | `task2-05-missing-affordance.png` |
| M12 | 1 | `/app/settings` | Still no provider status or Test connection. | `task1-06-missing-affordance.png` |
| M13 (partly) | 7 | `/app/alerts/active` | A spend alert now links to "Runs and their cost (Traces)" and "Cost & analytics" (`frontend/src/lib/alerts.ts:68`). These are the generic list and the empty cost page (N1), not the runs that spent the money in the alert's window. | — |
| m1–m3 | 1 | onboarding, project header, sidebar | Unchanged. | `task1-02-misleading.png`, `task1-04-missing-affordance.png`, `task1-05-missing-affordance.png` |
| m4–m7 | 2 | welcome panel, intent versions, outcome error, preview landing | Unchanged. | `task2-01-jargon.png`, `task2-02-misleading.png`, `task2-04-error.png`, `task2-07-missing-affordance.png` |
| m8 | 3 | `/app/eval/:runId` | Per-case results still show Actual without the expected value, input or description (`frontend/src/app/app/eval/[runId]/page.tsx:159-163`). | `task3-03-missing-affordance.png` |
| m9 | 3 | `/app/eval` | Release and dataset are still raw UUIDs, with no sealed marker (`frontend/src/app/app/eval/page.tsx:65-66`). | `task3-04-jargon.png` |
| m10 | 4 | `/app/releases/:id` title | Still `<capability UUID> v1` (`frontend/src/app/app/releases/[id]/page.tsx:205`). | `task4-01-jargon.png` |
| m12 | 4 | `/app/releases/:id` Audit tab | Actors are still UUIDs and actions are codes. The approvers' votes are not listed. | `task4-04-jargon.png` |
| m13 | 5 | `/app/repos/:id` file view | Still no "Edit this file". | `task5-02-missing-affordance.png` |
| m14, m15 | 7 | `/app/traces`, `/app/traces/:id` | Runs are still `manifest:<hex>`. Span costs all still show $0.0002. | `task7-02-jargon.png`, `task7-04-missing-affordance.png` |
| m16 | 8 | Roll back dialog | Still does not name the release that takes over, and asks for no reason. | `task8-01-missing-affordance.png` |
| p1–p4, p6 | 1, 2, 5 | onboarding, workspaces, settings, traces tile, MR subtitle | Unchanged. The MR subtitle still shows the author as a UUID (`frontend/src/app/app/merge-requests/[id]/page.tsx:104`). | `task1-01-misleading.png`, `task1-03-jargon.png`, `task1-07-jargon.png`, `task2-06-jargon.png`, `task5-03-jargon.png` |

### New findings

**N1. Cost & analytics loads, but always shows no spend** (**major**, task 7, `/app/admin/cost`, `task7-01-misleading.png`)
- What happened: opened from the spend alert ("$0.0223 of model spend in the last 3600s"), the page shows 0 rollup rows, a total cost of $0.0000 and 0 executions. Both charts say "No rollups yet. Ingest via POST /api/analytics/rollups to populate."
- Cause: `capability_cost_rollups` is written only by `POST /api/analytics/rollups` (`packages/server/src/routes/vault.ts:254`, through `CostRollupRepo.record`, `packages/server/src/repos/vault-extras.ts:325`). No run ever writes to it. The empty state tells the person to call the API (`frontend/src/app/app/admin/cost/page.tsx:84`, `:100`).
- Why it matters: B5 is fixed in form only. The page a spend alert links to says nothing was spent.
- Direction: roll each run's cost into the page as runs finish (or read it from the runs), and drop the ingest instruction.

**N2. A release's evaluation runs on the capability's Evaluations page are not told apart** (**minor**, task 3, `/app/capabilities/:id/eval` › Recent runs, `task3-02-missing-affordance.png`). A release evaluation makes one run per dataset. The table shows Run, Scorer, Score, Status and Started, but not the dataset or the release, so the run of a sealed dataset looks like any other. Direction: show the dataset (with the sealed marker) and the release version.

**N3. Opening a run in Traces also presses its "Copy hash" button** (**minor**, task 7 (also seen in task 2), `/app/traces` › Recent runs, `task7-03-error.png`). Each run is a link with a `HashChip` button inside it (`frontend/src/app/app/traces/page.tsx:283-315`). This is the button-in-a-control pattern that was fixed on release cards. A click on the middle of the row opened the trace and also tried to copy. Copying was not allowed, so `navigator.clipboard.writeText` rejected with nobody handling it (`frontend/src/components/brand/hash-chip.tsx:23`). The page threw "Write permission denied" and showed the person nothing. axe does not flag it. Direction: move the copy button out of the link, as on release cards, and report a failed copy.

**N4. The approval page names the release's maker by UUID** (**polish**, task 4, `/app/approvals/:releaseId` subtitle, `task4-03-jargon.png`). The subtitle reads "prod · review · created by <user UUID>" (`frontend/src/app/app/approvals/[releaseId]/page.tsx:113`). Direction: show the maker's name.

**N5. A new dataset's Inputs field starts as `{"question": ""}` for every capability** (**minor**, task 3, `/app/capabilities/:id/datasets` › Add a case; JSON note, no screenshot). The City namer takes `{"input": …}`, and the page does not say what shape the agent expects. A case written to the prefill would run the agent on an input it does not read. Direction: prefill from the capability's input schema or an accepted example.

### Task 2: why the built agent's run cannot be replayed

Task 2 still stops at Run task with "Anthropic responded 501: no recorded Claude exchange e958c123bd1de74e729b2c9a3bcc4ea0 (model claude-haiku-5-5)". To find out exactly which exchange is missing, the walk was run once more against a copy of the replay endpoint that also writes down each request it has no cassette for. That copy calls the same `startClaudeReplay` and `requestKey`, and it neither records nor forwards anything.

- **The missing exchange.** It is the single model call of the built Review tagger's only node, `review-tagger`. The Review tagger is a tool-less node, so the executor sends it through the router as one user message (`buildNodePrompt`, `packages/server/src/agents/executor/prompt.ts`). The body is `{"model":"claude-haiku-5-5","max_tokens":4096,"messages":[{"role":"user","content":"\n\n<Review Tagger system prompt>\n\n# User input\n{\"new_review\":\"<the review JSON, as a string>\"}"}]}`. The message is 5,823 characters. The system prompt ("You are the Review Tagger. You classify app store reviews …") comes from the recorded agent design (cassette `ad78cb8d2ad2…`). The key recomputes to the same `e958c123…`. It is stable: every model call before it is replayed, so the prompt is the same on every run.
- **Why it was never recorded.** The 22 cassettes in `frontend/tests/e2e/claude-cassettes/` cover the intent draft rounds, the plan, the build and the city and support-triage agents. No spec ever ran the built Review tagger successfully. Tier 20 (`frontend/tests/e2e/tier-20-outcome-runs.spec.ts`) runs a task on it *expecting* the 501 ("No exchange with the agent was recorded …"), with a different input (`{review: TASK}`), so its key is different too.
- **What would produce it.** One local run of task 2 in record mode: `PROMPTSHEON_CLAUDE_RECORD=1` with the operator key (the replay records only Haiku and refuses to record in CI). It would write `e958c123bd1de74e729b2c9a3bcc4ea0.json`: one Haiku call of about 1.5k input tokens and at most 4,096 output tokens. Tier 20's own input would stay unrecorded, so its expected failure still holds. Nothing was recorded for this re-walk, and no model was called.
- **Also seen.** The one Run task sent this same refused request 18 times (the outcome steward's three attempts, `STEWARD_MAX_ATTEMPTS`, `packages/server/src/application/steward.ts:8`, each retried). The walk fills the run form's `new_review` field with the review JSON, and that field carries it as a string, so the agent receives the review JSON-encoded inside a JSON string.

### Follow-up: fixes for the re-walk's findings, and task 2 recorded (2026-12-16)

- **N1** is fixed: the cost ledger adds each model call to its day's rollup in the same transaction (migration 135), and the manual ingest route is gone. **N2–N5** and **m8, m9, p6** are fixed: the release page evaluates and names its capability, the Traces and Goals rows no longer nest the copy button, and people, releases and datasets are named. A spend alert's Traces link opens the alert's window.
- **The 18 sends** came from 501 being treated as transient (router retries × job attempts). 501-class refusals are no longer retried. **The JSON-in-a-string input** came from the Run task form, which now sends a JSON field's parsed value.
- **Task 2 is recorded.** Tier 20 and task 2 were each run once in record mode (Haiku only, through the spend ledger: $0.0367 in all). Each run is three outcome attempts, and each attempt is the agent's call, one drift check and one verification per intent requirement. Tier 20 now asserts the recorded task completes with output, and a second, unrecorded task keeps the refused-run path covered.
- **Task 2 now completes with friction** and surfaces a product finding the missing recording had hidden:

**N6. The built agent stops for a setting the run form never asks for** (**major**, task 2, `/app/intents/:id` › Run a task). The Review tagger ran three attempts and ended *Incomplete* each time: "Configuration failure: run stopped (Step 0) … The go-live cutoff setting was not available to this run." The intent declares a go-live cutoff, but the task form offers only the input channels, so a first-time builder cannot get a result from their agent. Direction: ask for the settings an intent declares when the agent is built or a task is run, and pass them to the agent.

### Follow-up: the remaining findings that needed no product decision (2026-12-17)

- **Fixed:**
  - **m1, p1:** onboarding names the organisation it creates and says a workspace and project come next.
  - **m2:** the project page names its project and workspace, under a breadcrumb.
  - **m3:** Workspaces and Projects are in the main navigation.
  - **m4:** the welcome panel leads with "Describe the agent you want".
  - **p2:** the workspace form drops the unused organisation label.
  - **p3, p4:** Settings and the Traces cost tile speak plainly.
  - **M11 (feature brief 4), m7:** Run preview asks for the input and opens the trace of the run it made.
  - **m5 (in part):** intent versions label example reviews briefly. Reviews still make a version each, because the concurrency check and hash-addressed history rely on that.
  - **m6:** a failed run is explained in one sentence, without server paths, and unchecked criteria read "Not checked".
  - **m12:** voters and actions are named, and each vote is listed.
  - **m13:** a repository file offers "Edit this file".
  - **m14:** runs are named by capability and version, and sort by cost.
  - **m15:** span costs are precise, with each span's share of the run, and the most expensive span is marked.
  - **m16:** the Roll back dialog names the release that takes over and records a reason.
  - **Feature brief 9:** dataset cases can be edited, and the eval run page names its dataset.
- **Fixed with the feature briefs** ([outcomes](../roadmap/feature-briefs-2026-12-16.md)):
  - **M4 (brief 3):** a capability can be bound to a repository file, and a merge that changes it makes the capability's next version.
  - **M8 (brief 2):** a suite runs the agent on its datasets; pasting outputs stays as "Grade pasted outputs".
  - **M12 (brief 5):** Settings has a Model provider card with status and Test connection.
  - **N6 (brief 1):** building an agent asks for the settings its plan declares, and every run carries them.
- **Not yet re-walked:** task 2's walk needs a new Claude recording, because the run now carries the go-live cutoff.

### Files changed for the re-walk

- `frontend/tests/ux-walks/helpers/walk.ts`: `capabilitySection` (follow a capability section-bar link), `releaseCard` (a release card on `/app/releases`) and `Walk.consoleErrorsMatching`.
- `frontend/tests/ux-walks/helpers/release.ts`: doc comments brought up to date (the evaluation now passes, and the sign dialog shows the digest).
- `frontend/tests/ux-walks/task-{2..8}-*.walk.ts`: walk the current console as described above. Task 1 was unchanged.
