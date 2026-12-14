/**
 * Publishes the review to GitHub: inline comments, one summary comment, and an
 * advisory Check Run. Safe to re-run: summary comment and check run are updated
 * in place, inline comments are keyed by stable finding id, and nothing is
 * published if the PR head moved on or the PR closed.
 */
import { checkStale, StaleRunError } from '../github/stale-run.js';
import { CHECK_NAME, SUMMARY_MARKER, extractFindingIds, renderInlineComment, renderSummary, toAnnotations } from './render.js';

const SUMMARY_TITLE = { success: 'No findings', neutral: 'Review completed with notes', failure: 'Blocking finding' };

/**
 * @param {{
 *   client: ReturnType<import('../github/client.js').createGitHubClient>,
 *   run: import('../github/event-validator.js').ReviewRun,
 *   policy: ReturnType<typeof import('../findings/policy.js').applyPolicy>,
 *   summaryInput: Omit<import('./render.js').SummaryInput, 'policy' | 'movedToSummary' | 'run'>,
 *   conclusion: 'success'|'neutral'|'failure',
 *   logger: import('../log/logger.js').Logger,
 *   dryRun?: boolean
 * }} args
 * @returns {Promise<{status: 'published'|'dry_run'|'stale', reason?: string, inlinePosted: number, inlineSkippedExisting: number, inlineRejected: number, summaryAction: 'created'|'updated'|'none', checkRun: 'created'|'updated'|'unavailable'|'none', summaryMarkdown: string}>}
 */
export async function publishReview({ client, run, policy, summaryInput, conclusion, logger, dryRun = false }) {
  const base = { inlinePosted: 0, inlineSkippedExisting: 0, inlineRejected: 0, summaryAction: 'none', checkRun: 'none' };
  const assertFresh = async () => {
    const stale = checkStale(run, await client.getPullRequest(run.prNumber));
    if (stale.stale) throw new StaleRunError(stale.reason);
  };

  const render = (moved) => renderSummary({ ...summaryInput, run, policy, movedToSummary: moved });

  if (dryRun) return { ...base, status: 'dry_run', summaryMarkdown: render([]) };

  try {
    await assertFresh();

    // 1. Inline comments (idempotent by finding id).
    const existing = await client.listReviewComments(run.prNumber);
    const already = new Set(existing.flatMap((c) => extractFindingIds(c?.body)));
    const moved = [];
    for (const f of policy.inline) {
      if (already.has(f.id)) {
        base.inlineSkippedExisting += 1;
        continue;
      }
      try {
        await client.createReviewComment(run.prNumber, { commitSha: run.headSha, path: f.filePath, line: f.endLine ?? f.startLine, startLine: f.endLine ? f.startLine : undefined, body: renderInlineComment(f) });
        base.inlinePosted += 1;
      } catch (err) {
        if (err?.status === 422) {
          base.inlineRejected += 1;
          moved.push({ finding: f, reason: 'inline_rejected_by_github' });
          logger.warn('inline comment rejected by GitHub', { findingId: f.id });
        } else {
          throw err;
        }
      }
    }

    // 2. Re-check freshness right before the visible summary changes.
    await assertFresh();
    const summaryMarkdown = render(moved);

    // 3. Summary comment: update ours in place, otherwise create.
    const comments = await client.listIssueComments(run.prNumber);
    const mine = comments.find((c) => typeof c?.body === 'string' && c.body.startsWith(SUMMARY_MARKER));
    if (mine) {
      await client.updateIssueComment(mine.id, summaryMarkdown);
      base.summaryAction = 'updated';
    } else {
      await client.createIssueComment(run.prNumber, summaryMarkdown);
      base.summaryAction = 'created';
    }

    // 4. Advisory Check Run. Lacking `checks: write` must not fail the review.
    try {
      const annotations = toAnnotations(policy.inline);
      const output = {
        title: summaryInput.overall === 'idle' ? 'No analysis performed' : SUMMARY_TITLE[conclusion],
        summary: summaryMarkdown.slice(0, 60_000),
        ...(annotations.length > 0 ? { annotations } : {}),
      };
      const runs = await client.listCheckRunsForRef(run.headSha, CHECK_NAME);
      const prior = runs.find((r) => r?.app?.slug === 'github-actions' || r?.name === CHECK_NAME);
      const payload = { status: 'completed', conclusion, completed_at: new Date().toISOString(), output };
      if (prior) {
        await client.updateCheckRun(prior.id, payload);
        base.checkRun = 'updated';
      } else {
        await client.createCheckRun({ name: CHECK_NAME, head_sha: run.headSha, ...payload });
        base.checkRun = 'created';
      }
    } catch (err) {
      base.checkRun = 'unavailable';
      logger.warn('check run not published', { status: err?.status ?? null });
    }

    return { ...base, status: 'published', summaryMarkdown };
  } catch (err) {
    if (err instanceof StaleRunError) {
      logger.warn('review not published: run is stale', { reason: err.reason });
      return { ...base, status: 'stale', reason: err.reason, summaryMarkdown: '' };
    }
    throw err;
  }
}
