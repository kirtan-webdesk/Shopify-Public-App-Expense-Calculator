/**
 * AI review orchestration.
 *
 * `runAiReview` never throws for provider or validation problems. It returns a
 * status so the pipeline can say "AI review unavailable" truthfully and keep the
 * rest of the review (and CI) intact. A provider outage is never converted into
 * a clean result.
 */
import { buildPrompt } from './prompt.js';
import { AiProviderError } from './errors.js';
import { withRetry, withTimeout } from './retry.js';
import { parseAiResponse, validateAiFindings } from '../findings/ai-output.js';

/**
 * @typedef {object} AiReviewResult
 * @property {'completed'|'disabled'|'skipped'|'unavailable'|'failed'} status
 * @property {Readonly<import('../findings/model.js').ReviewFinding>[]} findings validated findings only
 * @property {{index: number, reason: string}[]} rejected findings rejected by validation (reasons only, no content)
 * @property {string} [errorCode] safe error category when status is unavailable/failed
 * @property {number} attempts provider calls made
 * @property {{inputTokens: number|null, outputTokens: number|null}} usage null when the provider did not report it
 * @property {string|null} provider
 * @property {string|null} model
 * @property {string|null} promptVersion
 * @property {number} durationMs
 */

const emptyResult = (status, extra = {}) => ({
  status,
  findings: [],
  rejected: [],
  attempts: 0,
  usage: { inputTokens: null, outputTokens: null },
  provider: null,
  model: null,
  promptVersion: null,
  durationMs: 0,
  ...extra,
});

/**
 * @param {{
 *   files: import('../sanitize/sanitizer.js').SanitizedFile[],
 *   config: import('../config/config.js').ReviewConfig,
 *   provider: import('./fake-provider.js').AiProvider | null,
 *   run: {headSha: string, reviewRunId?: string},
 *   logger: import('../log/logger.js').Logger,
 *   retry?: Parameters<typeof withRetry>[1],
 *   now?: () => number
 * }} args
 * @returns {Promise<AiReviewResult>}
 */
export async function runAiReview({ files, config, provider, run, logger, retry, now = Date.now }) {
  if (!config.ai.enabled || provider === null) return emptyResult('disabled');
  if (files.length === 0) return emptyResult('skipped', { errorCode: 'no_reviewable_files' });

  const started = now();
  const { system, user, promptVersion } = buildPrompt(files);
  const meta = { provider: provider.name, model: provider.model ?? config.ai.model, promptVersion };

  let response;
  let attempts = 0;
  try {
    const out = await withRetry(
      () => withTimeout((signal) => provider.review({ system, user, maxOutputTokens: config.ai.maxOutputTokens, signal }), config.ai.timeoutMs),
      { ...retry, onRetry: (info) => logger.warn('ai provider retry', info) },
    );
    response = out.value;
    attempts = out.attempts;
  } catch (err) {
    const code = err instanceof AiProviderError ? err.code : 'unknown';
    logger.error('ai review unavailable', { errorCode: code, attempts: err?.attempts ?? 1 });
    return emptyResult('unavailable', { ...meta, errorCode: code, attempts: err?.attempts ?? 1, durationMs: now() - started });
  }

  const usage = {
    inputTokens: Number.isFinite(response.usage?.inputTokens) ? response.usage.inputTokens : null,
    outputTokens: Number.isFinite(response.usage?.outputTokens) ? response.usage.outputTokens : null,
  };
  const common = { ...meta, model: response.model ?? meta.model, attempts, usage, durationMs: now() - started };

  const parsed = parseAiResponse(response.text);
  if (!parsed.ok) {
    logger.error('ai response rejected', { errorCode: parsed.code });
    return emptyResult('failed', { ...common, errorCode: parsed.code });
  }

  const { accepted, rejected } = validateAiFindings(parsed.items, files, {
    headSha: run.headSha,
    reviewRunId: run.reviewRunId,
    sourceName: `${provider.name}/${common.model}`,
  });
  logger.info('ai review validated', { received: parsed.items.length, accepted: accepted.length, rejected: rejected.length });
  return { ...emptyResult('completed', common), findings: accepted, rejected };
}
