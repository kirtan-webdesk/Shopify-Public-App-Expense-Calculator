# Configuration

All settings are environment variables (see `.env.example`). Invalid values fail fast with messages that name the variable but never print its value.

| Variable | Default | Notes |
|---|---|---|
| `ALLOWED_REPOSITORIES` | **required** | Comma list of `owner/repo`; anything else is ignored |
| `ALLOW_FORK_PRS` | `false` | Keep `false` unless a trusted runner design exists |
| `AI_REVIEW_ENABLED` | `false` | Needs the three variables below |
| `AI_PROVIDER_APPROVED` | `false` | Must be `true` only after WebDesk approves provider + data terms |
| `AI_PROVIDER` / `AI_MODEL` / `AI_API_KEY` | – | Key comes from a secret, never committed |
| `AI_REVIEW_TIMEOUT_MS` | `60000` | 1 000 – 600 000 |
| `AI_REVIEW_MAX_OUTPUT_TOKENS` | `4000` | 256 – 64 000 |
| `AI_REVIEW_CONFIDENCE_THRESHOLD` | `medium` | AI findings below it are suppressed |
| `AI_REVIEW_MAX_FILES` | `50` | |
| `AI_REVIEW_MAX_DIFF_BYTES` | `200000` | Total sanitized bytes |
| `AI_REVIEW_MAX_FILE_BYTES` | `60000` | Per file |
| `AI_REVIEW_MAX_SECRET_EVENTS_PER_FILE` | `5` | More → file omitted |
| `MAX_INLINE_COMMENTS` | `10` | 0 = summary only |
| `INCLUDE_PATHS` / `EXCLUDE_PATHS` | – | Comma-separated globs (`*`, `**`, `?`) |
| `REVIEW_CONFIG_VERSION` | `1` | Bump to force fresh run ids after policy changes |
| `GITHUB_TOKEN` | – | Provided by Actions |

## Repository file `.ai-review.json`

Read from the **base** commit only; can only tighten the central config.

```json
{
  "version": 1,
  "excludePaths": ["legacy/**", "**/*.snap"],
  "includePaths": ["src/**"],
  "confidenceThreshold": "high",
  "maxInlineComments": 5,
  "aiEnabled": false
}
```

Unknown keys or wrong types make the whole file ignored (recorded as `invalid:*` in metrics).

## Feeding existing check results

Keep your existing CI steps. Run them with `continue-on-error: true`, save reports, and describe them in a JSON file passed with `--checks review-checks.json`:

```json
[
  { "name": "eslint",     "kind": "eslint-json", "outcome": "${{ steps.eslint.outcome }}",  "report": "eslint.json" },
  { "name": "semgrep",    "kind": "sarif",       "outcome": "${{ steps.semgrep.outcome }}", "report": "semgrep.sarif" },
  { "name": "unit tests", "kind": "exit-code",   "outcome": "${{ steps.tests.outcome }}" }
]
```

`outcome` is `success | failure | cancelled | skipped`. A missing or malformed report is **unavailable/failed**, never clean. Report paths must stay inside the workspace (5 MB max).

## CLI

```
node src/cli.js review   [--dry-run] [--checks <file>] [--out <dir>]
node src/cli.js feedback [--out <dir>]
```

Exit codes: `0` reviewed/ignored/stale, `1` configuration or payload error, `2` PR could not be reviewed (diff unavailable / unexpected failure). `--dry-run` still reads from GitHub but writes nothing and saves `summary.md`.
