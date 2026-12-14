# Runbook & troubleshooting

## Before the pilot (open items for WebDesk)

1. Name the pilot repository (OD-01) and confirm Actions vs. GitHub App (OD-02).
2. Approve an AI provider, model, data terms and monthly budget (OD-03/OD-04); then follow [ai-provider.md](ai-provider.md).
3. Decide which deterministic checks feed the review and whether any may ever block (OD-05).
4. Protect `.github/workflows/**` (CODEOWNERS) and pin actions to commit SHAs.
5. Do **not** add the advisory Check Run to required status checks.

## Enabling on a repository

1. Copy `src/`, `package.json`, `package-lock.json` and the three workflows (or vendor this repo as an internal action).
2. Leave `AI_REVIEW_ENABLED=false` first: you get deterministic-check summaries and Check Runs with no data leaving GitHub.
3. After provider approval, set the variables/secret and open a synthetic PR.

## Rollback / disable

Set repository variable `AI_REVIEW_ENABLED=false` (AI off, rest continues), or disable the workflow, or delete it. Nothing else depends on it; no state to clean up.

## Reading a result

| Summary says | Meaning | Action |
|---|---|---|
| Completed, no findings | Everything ran; this is **not** a guarantee | Normal human review |
| Completed with partial coverage | Some files were not analysed (see table) | Review those files manually |
| Incomplete – AI review unavailable | Provider outage/timeout/auth | Re-run later; check logs for `errorCode` |
| Incomplete – check failed/unavailable | A check failed or its report was missing/malformed | Fix the check step |
| AI response failed validation | Model returned unusable output; discarded | Re-run; if frequent, review prompt/model |

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Exit code 1, "Invalid configuration" | A variable is missing/invalid; message names it |
| Nothing happens on a PR | Event ignored: closed, fork, repo not in `ALLOWED_REPOSITORIES`, unsupported action (check log `reason`) |
| No Check Run, comments present | Token lacks `checks: write` (reported as `checkRun: unavailable`) |
| Finding appears only in summary | No valid diff location, cap reached, informational, or GitHub rejected the inline position |
| File listed as "No diff available" | GitHub omits patches for very large/binary files |
| "GitHub file list truncated" | PR has more than 3 000 files; review is partial |
| Feedback not recorded | Commenter not OWNER/MEMBER/COLLABORATOR, id not published by the bot, or wrong state name |
| Exit code 2 | Diff could not be fetched or an unexpected error; PR was **not** reviewed |

## Metrics

`review-artifacts/metrics.json` (artifact, 30 days) holds counts, statuses, timings and token usage (`null` = not reported). Aggregate feedback with `summariseFeedback` over `feedback.jsonl` artifacts. Reports for the SOW's pilot metrics (precision, false-positive rate, time-to-review, cost) need real pilot data and are **not** produced yet.
