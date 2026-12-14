/**
 * End-to-end review pipeline. All I/O is injected so it can be tested offline.
 *
 * Failure policy: nothing here turns an outage into a clean result. Each stage
 * reports a status; the summary and Check Run say exactly what did and did not
 * run, and the process exit code (see cli.js) reflects an unreviewed PR.
 */
import { validatePullRequestEvent } from './github/event-validator.js';
import { collectChangedFiles, DiffCollectionError } from './diff/collect.js';
import { sanitizeChangedFiles } from './sanitize/sanitizer.js';
import { runAiReview } from './ai/review.js';
import { evaluateCheck } from './checks/check-results.js';
import { dedupeFindings } from './findings/dedupe.js';
import { applyPolicy } from './findings/policy.js';
import { computeConclusion, computeOverall } from './publish/status.js';
import { publishReview } from './publish/publisher.js';
import { applyRepoConfig, parseRepoConfig, REPO_CONFIG_PATH } from './config/repo-config.js';
import { buildRunMetrics } from './metrics/metrics.js';

/**
 * @typedef {object} PipelineResult
 * @property {'ignored'|'invalid'|'reviewed'|'stale'|'failed'} outcome
 * @property {string} [reason]
 * @property {object} [metrics]
 * @property {string} [summaryMarkdown]
 */

/**
 * @param {{
 *   event: {eventName: string, payload: unknown},
 *   config: import('./config/config.js').ReviewConfig,
 *   client: ReturnType<import('./github/client.js').createGitHubClient>,
 *   provider: import('./ai/fake-provider.js').AiProvider | null,
 *   checks?: {name: string, kind: string, outcome?: string, reportText?: string | null}[],
 *   logger: import('./log/logger.js').Logger,
 *   dryRun?: boolean,
 *   rootDir?: string,
 *   logsUrl?: string,
 *   retry?: object,
 *   now?: () => number
 * }} args
 * @returns {Promise<PipelineResult>}
 */
export async function runReview({ event, config: baseConfig, client, provider, checks = [], logger, dryRun = false, rootDir = process.cwd(), logsUrl, retry, now = Date.now }) {
  const started = now();

  const decision = validatePullRequestEvent(event, baseConfig);
  if (decision.status !== 'accepted') {
    logger.info('event not reviewed', { status: decision.status, reason: decision.reason });
    return { outcome: decision.status, reason: decision.reason };
  }
  const { run } = decision;
  const log = logger.child({ reviewRunId: run.reviewRunId, repository: run.repository, prNumber: run.prNumber });
  log.info('review started', { headSha: run.headSha });

  // Repository config: BASE commit only, stricter-only.
  let repoConfigStatus = 'absent';
  let config = baseConfig;
  try {
    const parsed = parseRepoConfig(await client.getFileText(REPO_CONFIG_PATH, run.baseSha));
    repoConfigStatus = parsed.status === 'invalid' ? `invalid:${parsed.code}` : parsed.status;
    if (parsed.status === 'invalid') log.warn('repository config ignored', { errorCode: parsed.code });
    config = applyRepoConfig(baseConfig, parsed);
  } catch (err) {
    repoConfigStatus = 'unavailable';
    log.warn('repository config could not be read; using central config', { status: err?.status ?? null });
  }

  // Collect and sanitize.
  let collected;
  try {
    collected = await collectChangedFiles(client, run);
  } catch (err) {
    if (err instanceof DiffCollectionError) {
      log.error('diff collection failed', { errorCode: err.code });
      return { outcome: 'failed', reason: err.code };
    }
    throw err;
  }
  const sanitized = sanitizeChangedFiles(collected.files, { ...config.limits, ...config.sanitize });
  log.info('diff sanitized', { ...sanitized.coverage, redactions: sanitized.redactionEvents.length });

  // Deterministic checks and AI review.
  const evaluated = checks.map((c) => evaluateCheck(c, { headSha: run.headSha, rootDir }));
  const tools = evaluated.map((e) => e.execution);
  const ai = await runAiReview({ files: sanitized.files, config, provider, run, logger: log, retry, now });

  // Combine, dedupe, apply policy.
  const all = [...evaluated.flatMap((e) => e.findings), ...ai.findings];
  const { findings, mergedCount } = dedupeFindings(all);
  const policyOptions = { confidenceThreshold: config.ai.confidenceThreshold, maxInlineComments: config.publish.maxInlineComments };
  const policy = applyPolicy(findings, sanitized.files, policyOptions);

  const overall = computeOverall({ coverage: sanitized.coverage, listTruncated: collected.listTruncated, tools, ai });
  const published = [...policy.inline, ...policy.summary.map((s) => s.finding)];
  const conclusion = computeConclusion({ overall, published, policyOptions });

  const summaryInput = {
    overall, coverage: sanitized.coverage, skipped: sanitized.skipped, listTruncated: collected.listTruncated,
    tools, ai, durationMs: now() - started, mergedDuplicates: mergedCount, ...(logsUrl ? { logsUrl } : {}),
  };

  const publishResult = await publishReview({ client, run, policy, summaryInput, conclusion, logger: log, dryRun });

  const metrics = buildRunMetrics({
    run, config, coverage: sanitized.coverage, listTruncated: collected.listTruncated, skipped: sanitized.skipped,
    redactionEvents: sanitized.redactionEvents, tools, ai, findings, policy, mergedDuplicates: mergedCount, overall, conclusion,
    publish: { status: publishResult.status, inlinePosted: publishResult.inlinePosted, inlineRejected: publishResult.inlineRejected, summaryAction: publishResult.summaryAction, checkRun: publishResult.checkRun },
    durationMs: now() - started, repoConfigStatus,
  });

  if (publishResult.status === 'stale') return { outcome: 'stale', reason: publishResult.reason, metrics };
  log.info('review finished', { overall, conclusion, published: published.length });
  return { outcome: 'reviewed', metrics, summaryMarkdown: publishResult.summaryMarkdown, overall, conclusion, aiStatus: ai.status };
}
