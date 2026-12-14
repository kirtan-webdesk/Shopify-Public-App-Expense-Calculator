/**
 * Provider-neutral error classification. Adapters translate their SDK/HTTP
 * errors into AiProviderError so the pipeline can decide whether to retry and
 * how to report "AI review unavailable" without knowing the provider.
 */

export const AI_ERROR_CODES = Object.freeze(['timeout', 'rate_limit', 'auth', 'outage', 'bad_request', 'unknown']);
const RETRYABLE = new Set(['timeout', 'rate_limit', 'outage']);

/** Error raised by a provider adapter. The message must never contain prompts, code or credentials. */
export class AiProviderError extends Error {
  /**
   * @param {'timeout'|'rate_limit'|'auth'|'outage'|'bad_request'|'unknown'} code
   * @param {string} message safe, short description
   * @param {{retryAfterMs?: number, cause?: unknown}} [options]
   */
  constructor(code, message, { retryAfterMs, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'AiProviderError';
    this.code = AI_ERROR_CODES.includes(code) ? code : 'unknown';
    this.retryable = RETRYABLE.has(this.code);
    this.retryAfterMs = Number.isFinite(retryAfterMs) ? retryAfterMs : undefined;
  }
}

/** Thrown when AI_PROVIDER names a provider that has no approved adapter. */
export class ProviderNotAvailableError extends Error {
  /** @param {string} provider */
  constructor(provider) {
    super(`No approved adapter is installed for AI provider "${String(provider).slice(0, 60)}". See docs/ai-provider.md.`);
    this.name = 'ProviderNotAvailableError';
  }
}
