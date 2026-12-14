# WebDesk AI-Powered Code Review & Bug Prediction System (vendored copy)

> Vendored into this repository under `.ai-review/`. Workflows: `.github/workflows/ai-review*.yml`. Run commands from this folder (`npm ci`), or from the repo root with `node .ai-review/src/cli.js`. Tests live upstream and are not vendored. Repository settings: `/.ai-review.json` (read from the base branch).

An **advisory** pull-request reviewer for GitHub. On every PR it collects and sanitizes the diff, ingests the repository's own deterministic check results, optionally asks an approved AI provider for structured findings, validates and de-duplicates everything, and publishes a summary comment, a Check Run and a small number of inline comments.

It never approves, merges, commits, deploys or edits code, and an outage never turns into a green result.

> **Status: engine complete, standalone, tested with synthetic fixtures only.** Google Gemini and Groq adapters are implemented (both approved by WebDesk); Groq has been verified live on a synthetic snippet. AI review is **off by default**. It has not been run against a real repository. See [docs/runbook.md](docs/runbook.md) → "Before the pilot".

## Quick start

```powershell
npm ci
npm test                                   # 131+ offline tests, no network
node scripts/generate-sample-output.js     # regenerates docs/sample-pr-output.md
```

Requires Node 22 or 24 (tested on Node 22 only). The only runtime dependency is `zod`.

## What it does

| Stage | Module | Notes |
|---|---|---|
| Event validation | `src/github/event-validator.js` | `pull_request` only; opened/reopened/synchronize; repo allowlist; forks blocked; SHA validation; deterministic run id |
| Diff collection | `src/diff/collect.js` | paginated PR files; truncation flagged |
| Sanitization | `src/sanitize/*` | path policy, secret redaction, size/file budgets, honest coverage (`full`/`partial`/`none`) |
| Deterministic checks | `src/checks/check-results.js` | ESLint JSON, SARIF, exit-code; states clean / findings / failed / skipped / unavailable |
| AI review | `src/ai/*` | swappable provider interface, timeout, bounded retry, nonce-delimited prompt, strict schema |
| Validation | `src/findings/ai-output.js` | file/line must exist in the sent diff; evidence must quote nearby code |
| De-dup + policy | `src/findings/dedupe.js`, `policy.js` | merge scanner/AI duplicates; confidence threshold; inline cap; AI can never block |
| Publishing | `src/publish/*` | idempotent summary, Check Run, inline comments; stale-run guard; Markdown-safe |
| Feedback | `src/feedback/feedback.js` | `/ai-review feedback <id> <state>` from trusted users |
| Metrics | `src/metrics/metrics.js` | counts/timings only; unmeasured = `null`, never `0` |

## Documentation

- [Architecture](docs/architecture.md)
- [Security & data handling](docs/security.md)
- [Configuration](docs/configuration.md)
- [Severity & confidence policy](docs/severity-and-confidence.md)
- [Adding an approved AI provider](docs/ai-provider.md)
- [Runbook & troubleshooting](docs/runbook.md)
- [Sample PR output](docs/sample-pr-output.md)
- Source of truth for scope: `.claude/WebDesk_AI_Code_Review_SPEC.md` and `.claude/WebDesk_AI_Code_Review_SOW.md`

## Guarantees enforced by tests

- AI is disabled unless `AI_PROVIDER_APPROVED=true` **and** a provider, model and key are set.
- Sensitive paths (`.env`, keys, certs…), lockfiles, dependency/build dirs and detected secrets never reach the provider.
- PR titles/descriptions are never sent; repository text is treated as untrusted (prompt injection fixtures).
- Malformed, off-diff or ungrounded AI output is rejected, never published as confirmed.
- Provider failure → "AI review unavailable" (never clean); partial coverage is stated.
- Reruns update the same comment/Check Run; stale runs publish nothing.
- Logs and metrics contain no code, diffs, prompts or secrets.
