# Architecture

```
GitHub pull_request event
        │
        ▼
 event-validator ──ignored/invalid──► exit (nothing runs)
        │ accepted (ReviewRun: repo, PR, base/head SHA, runId)
        ▼
 repo-config (.ai-review.json from BASE commit, stricter-only)
        ▼
 collect (paginated PR files) ──► sanitize (path policy → redact → budgets) ──► coverage
        │                                         │
        │                                         ▼
        │                              AI review (provider interface)
        │                              prompt → timeout/retry → parse → validate
        ▼                                         │
 deterministic checks (ESLint/SARIF/exit-code)    │
        └──────────────► findings ◄───────────────┘
                              │ dedupe → policy (threshold, inline cap, summary-only)
                              ▼
                    overall status + conclusion (never green on outage/partial)
                              ▼
        publisher: stale check → inline comments → summary → Check Run
                              ▼
                 metrics.json artifact (no code)
```

## Key decisions

| Decision | Choice | Why |
|---|---|---|
| Runtime | GitHub Actions + Node 22/24 (ESM) | Smallest trust surface (SOW OD-02 default); no server to host |
| Provider | Interface + registry; only `fake` ships | No provider approved (OD-03/OD-04) |
| Identity | Actions `GITHUB_TOKEN` | A GitHub App can be added later without changing the pipeline |
| State | None. Idempotency via hidden markers in comments and deterministic ids | No database/dashboard needed for the pilot |
| Feedback | `/ai-review feedback` comments | Works without a UI (OD-06 default) |
| Blocking | Never for AI findings | Advisory-only MVP |

## Identifiers

- **reviewRunId** `rr_<16 hex>`: hash of repo, PR, head SHA and config version. Stable across retries.
- **finding id** `f_<12 hex>`: hash of source, rule, file, line, category, title and head SHA. Same finding on the same commit → same id → no duplicate inline comment.

## Coverage model

`full`: nothing skipped for a *gap* reason. Policy exclusions (lockfiles, dependency/build dirs, binaries, sensitive paths, deleted/rename-only files) are listed but do not reduce coverage. `partial`: any file skipped for a gap (no patch from GitHub, unparseable, too large, file/byte budget, secret, unsafe path). `none`: nothing was analysable.

## Overall status

`incomplete` if any check failed/unavailable or the AI was unavailable/failed; `partial` if coverage is partial or GitHub truncated the file list; otherwise `complete`. Check Run conclusion is `success` only when `complete` with zero published findings; `failure` only if a deterministic source is explicitly configured as blocking (none by default).

## Extension points

- New provider → [ai-provider.md](ai-provider.md)
- New scanner format → add a parser in `src/checks/check-results.js` (`CHECK_KINDS`)
- Blocking deterministic checks → `blockingSources` in `PolicyOptions` (needs explicit WebDesk approval)
