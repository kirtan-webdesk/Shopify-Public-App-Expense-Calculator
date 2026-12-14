/**
 * Groq adapter (OpenAI-compatible Chat Completions API).
 *
 * Approved by WebDesk for code review. Security notes:
 *  - fixed HTTPS host; the model name travels in the JSON body, never the URL;
 *  - the API key is sent in the Authorization header only;
 *  - errors carry a category and HTTP status only (no prompt, code, headers or key);
 *  - the response size is capped before parsing.
 */
import { AiProviderError } from './errors.js';

const ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,80}$/;
const MAX_RESPONSE_CHARS = 1_000_000;

function classifyStatus(status, retryAfterSeconds) {
  const retryAfterMs = Number.isFinite(retryAfterSeconds) ? retryAfterSeconds * 1000 : undefined;
  if (status === 429) return new AiProviderError('rate_limit', 'Groq API rate limited (HTTP 429)', { retryAfterMs });
  if (status === 401 || status === 403) return new AiProviderError('auth', `Groq API rejected the credentials (HTTP ${status})`);
  if (status === 408) return new AiProviderError('timeout', 'Groq API timed out (HTTP 408)');
  if (status >= 500) return new AiProviderError('outage', `Groq API unavailable (HTTP ${status})`, { retryAfterMs });
  if (status >= 400) return new AiProviderError('bad_request', `Groq API rejected the request (HTTP ${status})`);
  return new AiProviderError('unknown', `Unexpected Groq API status (HTTP ${status})`);
}

/**
 * @param {{apiKey: string, model: string, fetchImpl?: typeof fetch}} options
 * @returns {import('./fake-provider.js').AiProvider}
 * @throws {TypeError} when the key is empty or the model name is unsafe
 */
export function createGroqProvider({ apiKey, model, fetchImpl = fetch }) {
  if (typeof apiKey !== 'string' || apiKey.length === 0) throw new TypeError('Groq provider requires an API key');
  if (!MODEL_PATTERN.test(model) || model.includes('..') || model.endsWith('/')) throw new TypeError('Groq provider model name is invalid');

  return {
    name: 'groq',
    model,
    async review({ system, user, maxOutputTokens, signal }) {
      let res;
      try {
        res = await fetchImpl(ENDPOINT, {
          method: 'POST',
          signal,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model,
            messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
            temperature: 0,
            max_completion_tokens: maxOutputTokens,
            response_format: { type: 'json_object' },
            // Reasoning tokens count against max_completion_tokens; keep them small so the answer is not truncated.
            ...(model.startsWith('openai/gpt-oss') ? { reasoning_effort: 'low' } : {}),
          }),
        });
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) throw new AiProviderError('timeout', 'Groq API request aborted');
        throw new AiProviderError('outage', 'Groq API network error');
      }

      if (!res.ok) throw classifyStatus(res.status, Number(res.headers?.get?.('retry-after')));

      let raw;
      try {
        raw = await res.text();
      } catch {
        throw new AiProviderError('outage', 'Groq API response could not be read');
      }
      if (raw.length > MAX_RESPONSE_CHARS) throw new AiProviderError('unknown', 'Groq API response too large');

      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        throw new AiProviderError('unknown', 'Groq API returned invalid JSON');
      }

      const content = data?.choices?.[0]?.message?.content;
      const u = data?.usage;
      const usage = Number.isFinite(u?.prompt_tokens) && Number.isFinite(u?.completion_tokens)
        ? { inputTokens: u.prompt_tokens, outputTokens: u.completion_tokens }
        : null;
      // Truncated (finish_reason "length") or empty output is passed on as-is: the strict parser
      // rejects it and the run is reported as "AI response failed validation", never as clean.
      return { text: typeof content === 'string' ? content : '', usage, model: typeof data?.model === 'string' ? data.model : undefined };
    },
  };
}
