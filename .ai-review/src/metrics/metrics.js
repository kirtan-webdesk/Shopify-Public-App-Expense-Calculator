/**
 * Safe operational metrics (SOW module 8). Contains counts, statuses and
 * timings only: never diffs, code, prompts, finding text, secrets or file
 * contents. Values that could not be measured are null ("unavailable"), never 0.
 */
import { SEVERITIES } from '../findings/model.js';

export const METRICS_SCHEMA_VERSION = 1;

function countBy(list, keyFn) {
  const out = {};
  for (const item of list) {
    const k = keyFn(item);
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

/**
 * @param {{
 *   run: import('../github/event-validator.js').ReviewRun,
 *   config: import('../config/config.js').ReviewConfig,
 *   coverage: object, listTruncated: boolean, skipped: {reason: string}[], redactionEvents: {rule: string}[],
 *   tools: {name: string, status: string}[], ai: import('../ai/review.js').AiReviewResult,
 *   findings: object[], policy: {inline: object[], summary: object[], suppressed: object[]},
 *   mergedDuplicates: number, overall: string, conclusion: string,
 *   publish: {status: string, inlinePosted: number, inlineRejected: number, summaryAction: string, checkRun: string} | null,
 *   durationMs: number, repoConfigStatus: string, promptVersion?: string|null
 * }} input
 */
export function buildRunMetrics(input) {
  const { run, ai, policy } = input;
  const published = [...policy.inline, ...policy.summary.map((s) => s.finding)];
  return {
    schemaVersion: METRICS_SCHEMA_VERSION,
    reviewRunId: run.reviewRunId,
    repository: run.repository,
    prNumber: run.prNumber,
    headSha: run.headSha,
    durationMs: input.durationMs,
    overall: input.overall,
    conclusion: input.conclusion,
    config: { ...safeConfig(input.config), repoConfig: input.repoConfigStatus },
    coverage: input.coverage,
    listTruncated: input.listTruncated,
    skippedByReason: countBy(input.skipped, (s) => s.reason),
    redactionsByRule: countBy(input.redactionEvents, (e) => e.rule),
    tools: input.tools.map((t) => ({ name: t.name, status: t.status })),
    ai: {
      status: ai.status,
      errorCode: ai.errorCode ?? null,
      provider: ai.provider,
      model: ai.model,
      promptVersion: ai.promptVersion,
      attempts: ai.attempts,
      durationMs: ai.durationMs,
      inputTokens: ai.usage.inputTokens,
      outputTokens: ai.usage.outputTokens,
      estimatedCostUsd: null,
      rejectedByReason: countBy(ai.rejected, (r) => r.reason),
    },
    findings: {
      total: input.findings.length,
      published: published.length,
      inline: policy.inline.length,
      summaryOnly: policy.summary.length,
      suppressed: policy.suppressed.length,
      mergedDuplicates: input.mergedDuplicates,
      bySeverity: Object.fromEntries(SEVERITIES.map((s) => [s, published.filter((f) => f.severity === s).length])),
      bySource: countBy(published, (f) => f.source),
    },
    publish: input.publish,
  };
}

function safeConfig(config) {
  return {
    aiEnabled: config.ai.enabled,
    confidenceThreshold: config.ai.confidenceThreshold,
    maxInlineComments: config.publish.maxInlineComments,
    configVersion: config.configVersion,
  };
}

/**
 * Aggregate feedback records into counts. Findings with no feedback are
 * "no feedback yet", not "false positive" or "valid".
 *
 * @param {{state: string}[]} records
 * @param {number} publishedFindings
 */
export function summariseFeedback(records, publishedFindings) {
  const byState = countBy(records, (r) => r.state);
  const withFeedback = records.length;
  const decided = (byState.valid ?? 0) + (byState.fixed ?? 0) + (byState.false_positive ?? 0);
  return {
    byState,
    withFeedback,
    noFeedbackYet: Math.max(0, publishedFindings - withFeedback),
    falsePositiveRate: decided === 0 ? null : (byState.false_positive ?? 0) / decided,
  };
}
