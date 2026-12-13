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
