# Intent elicitation benchmark

6 requests for an agent (`evals/intent-benchmark.json`), 3 dev and 3 held out, each labelled with the ambiguities a good first round must surface (assumptions) and the behaviours its acceptance criteria must pin down. The intent elicitation agent answers each request once on recorded Claude (`claude-haiku-5-5`). A topic counts as surfaced when one of its keywords appears, case-insensitively, in the round's assumptions or questions; as pinned down when one appears in a criterion's given, when or then. Scores are keyword matches, so they are deterministic on the recorded rounds.

The control scores each request's assumption topics against the round of the next request of its split: it stays low only when the keywords are specific to their request. Rates pool every labelled topic of a split, with 95% Wilson score intervals; topics of one request are not independent trials, so the intervals understate the uncertainty.

| Split | Requests | Assumptions surfaced | Criteria pinned down | Control (another request's round) |
| --- | --- | --- | --- | --- |
| dev | 3 | 11/12 = 91.7% (64.6%–98.5%) | 5/6 = 83.3% (43.6%–97.0%) | 1/12 = 8.3% (1.5%–35.4%) |
| held-out | 3 | 12/12 = 100.0% (75.8%–100.0%) | 5/6 = 83.3% (43.6%–97.0%) | 3/12 = 25.0% (8.9%–53.2%) |

| Request | Split | Assumptions | Criteria | Control | Missed topics |
| --- | --- | --- | --- | --- | --- |
| intent-01 | dev | 3/4 | 2/2 | 1/4 | assumption: what the agent can look up |
| intent-02 | dev | 4/4 | 2/2 | 0/4 | - |
| intent-03 | dev | 4/4 | 1/2 | 0/4 | criterion: talk that is not an action is left out |
| intent-04 | held-out | 4/4 | 1/2 | 0/4 | criterion: an uncovered question is not guessed |
| intent-05 | held-out | 4/4 | 2/2 | 2/4 | - |
| intent-06 | held-out | 4/4 | 2/2 | 1/4 | - |

## Round trip from the restatement

Each held-out round's restatement is elicited again on its own, with the original request withheld; retention is the share of the criteria topics the original round pinned down that the restated round still pins down.

Mean retention: 100.0%. Criteria pinned down from the restatement alone: 6/6 = 100.0% (61.0%–100.0%).

| Request | Criteria (original) | Criteria (restatement) | Retention | Missed after the round trip |
| --- | --- | --- | --- | --- |
| intent-04 | 1/2 | 2/2 | 100% | - |
| intent-05 | 2/2 | 2/2 | 100% | - |
| intent-06 | 2/2 | 2/2 | 100% | - |

Missed: intent-01 (what the agent can look up); intent-03 (talk that is not an action is left out); intent-04 (an uncovered question is not guessed).
