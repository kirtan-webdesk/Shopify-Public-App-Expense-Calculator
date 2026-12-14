/**
 * Bounded retry with exponential backoff and jitter, plus a hard timeout.
 * Retries are capped (never unbounded) and only for retryable provider errors.
 */
import { AiProviderError } from './errors.js';

const realSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Run `fn` with a timeout. `fn` receives an AbortSignal that fires on timeout.
 *
 * @template T
 * @param {(signal: AbortSignal) => Promise<T>} fn
 * @param {number} timeoutMs
 * @returns {Promise<T>}
 * @throws {AiProviderError} code 'timeout' when the deadline passes
 */
export async function withTimeout(fn, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      // Reject BEFORE aborting: an adapter that reacts to the abort (by throwing
      // AbortError or resolving) must not win the race and hide the timeout.
      reject(new AiProviderError('timeout', `AI provider did not respond within ${timeoutMs} ms`));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([fn(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Retry an operation on retryable AiProviderError only.
 *
 * @template T
 * @param {() => Promise<T>} fn
 * @param {{maxAttempts?: number, baseDelayMs?: number, maxDelayMs?: number, sleep?: (ms: number) => Promise<void>, random?: () => number, onRetry?: (info: {attempt: number, errorCode: string, delayMs: number}) => void}} [options]
 * @returns {Promise<{value: T, attempts: number}>}
 * @throws the last error when attempts are exhausted or the error is not retryable
 */
export async function withRetry(fn, { maxAttempts = 3, baseDelayMs = 500, maxDelayMs = 8000, sleep = realSleep, random = Math.random, onRetry } = {}) {
  const attemptsAllowed = Math.min(Math.max(1, maxAttempts), 5);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return { value: await fn(), attempts: attempt };
    } catch (err) {
      const retryable = err instanceof AiProviderError && err.retryable;
      if (!retryable || attempt >= attemptsAllowed) {
        if (err instanceof Error) err.attempts = attempt;
        throw err;
      }
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const jittered = Math.round(backoff * (0.5 + random() * 0.5));
      const delayMs = Math.min(maxDelayMs, Math.max(jittered, err.retryAfterMs ?? 0));
      onRetry?.({ attempt, errorCode: err.code, delayMs });
      await sleep(delayMs);
    }
  }
}
