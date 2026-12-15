/**
 * Overall review status and Check Run conclusion.
 *
 * Rules (SOW 4.2, module 6):
 *  - a tool or AI outage is never converted into a green result;
 *  - partial coverage is never reported as complete;
 *  - 'success' only when everything ran, coverage is full and nothing was published;
 *  - 'failure' only when a deterministic finding was explicitly configured to block;
 *    AI findings are advisory and can never produce 'failure'.
 */
import { isBlocking } from '../findings/policy.js';

/**
 * @param {{
 *   coverage: {status: string}, listTruncated: boolean,
 *   tools: {status: string}[], ai: {status: string}
 * }} input
 * @returns {'complete'|'partial'|'incomplete'|'idle'}
 */
export function computeOverall({ coverage, listTruncated, tools, ai }) {
  const toolBroken = tools.some((t) => t.status === 'failed' || t.status === 'unavailable');
  const aiBroken = ai.status === 'unavailable' || ai.status === 'failed';
  if (toolBroken || aiBroken) return 'incomplete';
  // Everything in the change was excluded by policy or deleted (no gap skips): there was nothing
  // reviewable, which is "no analysis", not "partial coverage".
  if (coverage.status === 'none' && coverage.filesSkippedGap === 0 && !listTruncated) return 'idle';
  if (coverage.status !== 'full' || listTruncated) return 'partial';
  // Nothing actually analysed the change (AI off/skipped and no check produced a result):
  // that is not a pass, so it must never look like one.
  const aiRan = ai.status === 'completed';
  const toolRan = tools.some((t) => t.status === 'clean' || t.status === 'findings');
  if (!aiRan && !toolRan) return 'idle';
  return 'complete';
}

/**
 * @param {{
 *   overall: 'complete'|'partial'|'incomplete'|'idle',
 *   published: Readonly<import('../findings/model.js').ReviewFinding>[],
 *   policyOptions: import('../findings/policy.js').PolicyOptions
 * }} input
 * @returns {'success'|'neutral'|'failure'}
 */
export function computeConclusion({ overall, published, policyOptions }) {
  if (published.some((f) => isBlocking(f, policyOptions))) return 'failure';
  if (overall === 'complete' && published.length === 0) return 'success';
  return 'neutral';
}
