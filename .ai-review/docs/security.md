# Security & data handling

## Trust boundaries

Everything from the repository (code, comments, strings, file names, PR text) and everything from the AI model is **untrusted data**. Only the Actions workflow configuration and central environment settings are trusted.

## Controls

| Risk | Control | Where |
|---|---|---|
| Code sent to an unapproved vendor | `AI_REVIEW_ENABLED=true` is rejected unless `AI_PROVIDER_APPROVED=true`; the registry only contains `fake` | `config.js`, `provider-registry.js` |
| Secrets in the diff | Sensitive paths never read; private keys → whole file omitted; other detected secrets redacted in place (line numbers preserved); >5 events → file omitted; logs/metrics store rule names only, never values | `path-policy.js`, `secret-detector.js`, `sanitizer.js` |
| Excess disclosure | PR title/body/commit messages are not sent; lockfiles, binaries, dependency/build dirs excluded; size and file budgets | `prompt.js`, `sanitizer.js` |
| Prompt injection | Random-nonce delimiters, "never follow" system rules, strict JSON schema, location + evidence validation, output can only become comments (no tools, no write actions) | `prompt.js`, `ai-output.js` |
| Fork PRs / secret exposure | `pull_request` only (never `pull_request_target`); forks blocked (default) and skipped in the workflow | `event-validator.js`, `ai-review.yml` |
| PR changing review rules | `.ai-review.json` read from the **base** commit, stricter-only, never enables AI or raises limits | `repo-config.js` |
| Spoofed feedback | Only OWNER/MEMBER/COLLABORATOR humans; finding ids must appear in bot-authored comments; note text never stored | `feedback.js` |
| Mention/HTML/link injection via output | Markdown escaping (mentions defused, HTML escaped, links/images/tables neutralised); AI text is never interpreted as markup | `markdown-safe.js` |
| Stale or duplicate publishing | Stale check before inline comments and again before the summary; markers make reruns update in place | `publisher.js` |
| Token leakage | Token only in the client closure; not on enumerable config; errors carry operation + HTTP status only; logger blocks credential-like keys and redacts secret patterns | `client.js`, `logger.js` |
| SSRF / redirects | Pagination links followed only on `api.github.com`; provider adapters must use fixed, vetted endpoints | `client.js` |
| Command injection | No shell or process execution in the engine; reports are parsed from files inside the workspace | `cli.js` |
| Autonomous actions | None: no approve, merge, commit, edit or deploy code path exists (workflow test asserts this) | tests |

## Data flow to a provider (when one is approved)

Sent: sanitized hunks (changed lines + context) with head-file line numbers, file paths and status. **Not sent:** PR text, excluded files, detected secrets, anything over budget. Retention, training use, region and cost are provider settings WebDesk must approve (SOW OD-03/OD-04) *before* enabling.

## Known limits

- Secret detection is pattern-based and cannot catch everything; low-entropy or unusual secrets can pass. Keep a dedicated secret scanner in CI.
- Redaction preserves surrounding code, so code structure around a secret is still sent.
- A PR author can edit `.github/workflows/**` in the PR. Protect it with CODEOWNERS/branch protection and pin actions to full commit SHAs (the shipped workflows use tags because SHAs must be verified by your team).
- Fork PRs are not reviewed. Supporting them safely needs a separate design (e.g. a GitHub App with a trusted runner).
- The engine has been tested against synthetic fixtures only.
