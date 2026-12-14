# AI providers

## Shipped adapters

| `AI_PROVIDER` | Status | Notes |
|---|---|---|
| `fake` | Offline, tests/dry runs | Never contacts a network |
| `groq` | **Approved by WebDesk**, verified live on 2026-12-14 (`src/ai/groq-provider.js`) | OpenAI-compatible Chat Completions, e.g. `AI_MODEL=openai/gpt-oss-20b`. Key in the `Authorization` header only. JSON mode, temperature 0, `reasoning_effort: low` for gpt-oss models. Live check on a synthetic snippet: 5/5 runs completed with one validated finding each (prompt v2), ~700 input / ~400-700 output tokens, ~2 s. |
| `google` | **Approved by WebDesk** (Gemini, `src/ai/google-provider.js`) | `AI_MODEL` e.g. `models/gemini-2.5-flash`. Key sent in the `x-goog-api-key` header only. JSON-only output, temperature 0, thinking budget capped at 1024 tokens. Needs a Google project with **billing enabled**: with the free tier Google returns 403 `PERMISSION_DENIED` on generation (reported as `auth` → "AI review unavailable"). A live generation call was denied for billing reasons on 2026-12-14 and has not been retried since the project moved to Groq. |

Token usage comes from Google's `usageMetadata` (output = candidate + thinking tokens). Cost is not estimated until WebDesk supplies approved pricing.

# Adding another approved provider

**Do not start until** WebDesk management/security has approved the provider, model, data-processing terms (retention, training use, region), budget and the API-key owner (SOW OD-03/OD-04). Never put a key in the repository.

## Steps

1. Create `src/ai/<provider>-provider.js` exporting a factory that returns an `AiProvider`:
   ```js
   { name: 'vendor', model, async review({ system, user, maxOutputTokens, signal }) {
       // call the vendor over HTTPS (fixed, vetted endpoint), pass `signal`
       // return { text, usage: { inputTokens, outputTokens } | null, model }
   } }
   ```
2. Translate vendor errors into `AiProviderError(code, safeMessage, { retryAfterMs })` with `code` one of `timeout | rate_limit | auth | outage | bad_request | unknown`. **Never** put prompts, code, headers or keys in the message.
3. Register it in `src/ai/provider-registry.js` (`createProvider`).
4. Ask the vendor for JSON-only output, and keep the contract in `src/ai/prompt.js` (bump `PROMPT_VERSION` on any change).
5. Add tests with a mocked fetch: success, malformed JSON, 429 with retry-after, 5xx, timeout/abort, auth failure, usage missing.
6. Set repository variables `AI_PROVIDER`, `AI_MODEL`, `AI_REVIEW_ENABLED=true`, `AI_PROVIDER_APPROVED=true` and secret `AI_API_KEY`.
7. Run a **dry run** on a synthetic PR first, then enable on the pilot repository only.

## What the pipeline already guarantees

Timeout, bounded retries with backoff + jitter (max 5 attempts), strict output schema, location and evidence validation, redaction before sending, graceful "AI review unavailable", token usage recorded as `null` when not reported, and no cost estimate unless you implement one from approved pricing.
