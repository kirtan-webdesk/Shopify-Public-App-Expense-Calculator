/**
 * Google Gemini adapter (Generative Language API, `generateContent`).
 *
 * Approved by WebDesk for code review. Security notes:
 *  - fixed HTTPS host; the model name is validated so it cannot alter the path;
 *  - the API key is sent in the `x-goog-api-key` header, never in the URL;
 *  - errors carry a category and HTTP status only (no prompt, code, headers or key);
 *  - the response size is capped before parsing.
 */
import { AiProviderError } from './errors.js';

const HOST = 'https://generativelanguage.googleapis.com';
const MODEL_PATTERN = /^(?:models\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const MAX_RESPONSE_CHARS = 1_000_000;
/** Bounded "thinking" budget so reasoning tokens cannot consume the whole output allowance. */
const THINKING_BUDGET = 1024;

function classifyStatus(status, retryAfterSeconds) {
  const retryAfterMs = Number.isFinite(retryAfterSeconds) ? retryAfterSeconds * 1000 : undefined;
  if (status === 429) return new AiProviderError('rate_limit', 'Google API rate limited (HTTP 429)', { retryAfterMs });
  if (status === 401 || status === 403) return new AiProviderError('auth', `Google API rejected the credentials (HTTP ${status})`);
  if (status === 408) return new AiProviderError('timeout', 'Google API timed out (HTTP 408)');
  if (status >= 500) return new AiProviderError('outage', `Google API unavailable (HTTP ${status})`, { retryAfterMs });
  if (status >= 400) return new AiProviderError('bad_request', `Google API rejected the request (HTTP ${status})`);
  return new AiProviderError('unknown', `Unexpected Google API status (HTTP ${status})`);
}

/**
 * @param {{apiKey: string, model: string, fetchImpl?: typeof fetch}} options
 * @returns {import('./fake-provider.js').AiProvider}
 * @throws {TypeError} when the key is empty or the model name is unsafe
 */
export function createGoogleProvider({ apiKey, model, fetchImpl = fetch }) {
  if (typeof apiKey !== 'string' || apiKey.length === 0) throw new TypeError('Google provider requires an API key');
  if (!MODEL_PATTERN.test(model)) throw new TypeError('Google provider model name is invalid');
  const modelPath = model.startsWith('models/') ? model : `models/${model}`;
  const url = `${HOST}/v1beta/${modelPath}:generateContent`;

  return {
    name: 'google',
    model: modelPath.slice('models/'.length),
    async review({ system, user, maxOutputTokens, signal }) {
      let res;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          signal,
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: system }] },
            contents: [{ role: 'user', parts: [{ text: user }] }],
            generationConfig: {
              maxOutputTokens,
              temperature: 0,
              responseMimeType: 'application/json',
              thinkingConfig: { thinkingBudget: THINKING_BUDGET },
            },
          }),
        });
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) throw new AiProviderError('timeout', 'Google API request aborted');
        throw new AiProviderError('outage', 'Google API network error');
      }

      if (!res.ok) throw classifyStatus(res.status, Number(res.headers?.get?.('retry-after')));

      let raw;
      try {
        raw = await res.text();
      } catch {
        throw new AiProviderError('outage', 'Google API response could not be read');
      }
      if (raw.length > MAX_RESPONSE_CHARS) throw new AiProviderError('unknown', 'Google API response too large');

      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        throw new AiProviderError('unknown', 'Google API returned invalid JSON');
      }

      if (data?.promptFeedback?.blockReason) throw new AiProviderError('bad_request', 'Google API blocked the prompt');
      const candidate = data?.candidates?.[0];
      const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
      const text = parts.filter((p) => typeof p?.text === 'string' && p.thought !== true).map((p) => p.text).join('');

      const u = data?.usageMetadata;
      const out = (Number.isFinite(u?.candidatesTokenCount) ? u.candidatesTokenCount : 0) + (Number.isFinite(u?.thoughtsTokenCount) ? u.thoughtsTokenCount : 0);
      const usage = Number.isFinite(u?.promptTokenCount) ? { inputTokens: u.promptTokenCount, outputTokens: out } : null;
      // A truncated or empty answer is passed on as-is: the strict parser rejects it and the run
      // is reported as "AI response failed validation", never as a clean result.
      return { text, usage, model: typeof data?.modelVersion === 'string' ? data.modelVersion : undefined };
    },
  };
}
