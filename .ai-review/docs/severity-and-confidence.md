# Severity and confidence policy

Severity and confidence are **independent**.

**Severity** = impact if the finding is real: `critical`, `high`, `medium`, `low`, `informational`.
**Confidence** = how sure the source is that it is real: `high`, `medium`, `low`.

| Source | Severity | Confidence |
|---|---|---|
| AI | Set by the model, schema-validated | Set by the model |
| ESLint | error → medium, warning → low (original label kept in `toolSeverity`) | high |
| SARIF | error → high, warning → medium, note → low, none → informational | high |
| Failed CI step | high | high |

## Publishing rules

1. AI findings below `AI_REVIEW_CONFIDENCE_THRESHOLD` are **suppressed** (counted in the summary).
2. Scanner/test findings are never dropped by that threshold.
3. Inline comment only if the whole line range is visible in the diff, the finding touches changed lines (AI), it is not informational, and the cap (`MAX_INLINE_COMMENTS`) is not reached; most severe first.
4. Everything else goes in the summary with the reason.
5. Duplicates at the same spot are merged; the deterministic source wins and keeps its own severity.

## Blocking

AI findings are **advisory and can never fail a check**, whatever the severity. A deterministic source can block only if WebDesk explicitly lists it in `blockingSources` (default: none). The Check Run conclusion is `success` only for a complete review with no findings; otherwise `neutral`.

## Calibration (to do with real data)

Thresholds are conservative defaults. Review feedback counts (`valid` / `false_positive` …) after the pilot and adjust the threshold. Feedback absence is reported as "no feedback yet", never as valid or false positive.
