/**
 * Validation of the GitHub pull-request event that starts a review.
 *
 * Outcomes are values, not exceptions:
 *  - `accepted`  → a normalised, trusted `ReviewRun` description
 *  - `ignored`   → a valid-but-unsupported/unauthorised event; nothing is run
 *  - `invalid`   → a malformed payload; the workflow should report an error
 *
 * `pull_request_target` is deliberately unsupported: it runs with write-capable
 * secrets in the context of the base branch and is the classic way to expose
 * secrets to untrusted fork code (SOW 9.2).
 */
import { createHash } from 'node:crypto';

const SHA_PATTERN = /^[0-9a-f]{40}$/i;

function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v) {
  return typeof v === 'string' ? v : '';
}

/**
 * Deterministic review-run id. Stable across workflow retries for the same
 * repository, PR, head commit and configuration, so retries are idempotent.
 *
 * @param {{repository: string, prNumber: number, headSha: string, configVersion: string}} parts
 * @returns {string}
 */
export function makeReviewRunId({ repository, prNumber, headSha, configVersion }) {
  const digest = createHash('sha256')
    .update(`${repository.toLowerCase()}#${prNumber}@${headSha.toLowerCase()}|cfg:${configVersion}`)
    .digest('hex');
  return `rr_${digest.slice(0, 16)}`;
}

/**
 * @typedef {object} ReviewRun
 * @property {string} reviewRunId
 * @property {string} repository lower-cased owner/repo
 * @property {number} prNumber
 * @property {string} baseSha
 * @property {string} headSha
 * @property {string} action
 * @property {boolean} isFork
 */

/**
 * @typedef {{status: 'accepted', run: ReviewRun}
 *   | {status: 'ignored', reason: string}
 *   | {status: 'invalid', reason: string}} EventDecision
 */

/**
 * Validate a pull-request event.
 *
 * @param {{eventName: string, payload: unknown}} event
 * @param {import('../config/config.js').ReviewConfig} config
 * @returns {EventDecision}
 */
export function validatePullRequestEvent({ eventName, payload }, config) {
  if (eventName !== 'pull_request') return { status: 'ignored', reason: 'unsupported_event' };
  if (!isObject(payload)) return { status: 'invalid', reason: 'malformed_payload' };

  const action = str(payload.action);
  if (!config.allowedActions.includes(action)) return { status: 'ignored', reason: 'unsupported_action' };

  const pr = payload.pull_request;
  const repo = payload.repository;
  if (!isObject(pr) || !isObject(repo) || !isObject(pr.base) || !isObject(pr.head)) {
    return { status: 'invalid', reason: 'malformed_payload' };
  }

  const repository = str(repo.full_name).toLowerCase();
  if (!config.repositories.includes(repository)) return { status: 'ignored', reason: 'repository_not_allowed' };

  const baseRepo = isObject(pr.base.repo) ? str(pr.base.repo.full_name).toLowerCase() : '';
  if (baseRepo !== repository) return { status: 'invalid', reason: 'repository_mismatch' };

  const prNumber = pr.number;
  if (!Number.isInteger(prNumber) || prNumber <= 0) return { status: 'invalid', reason: 'invalid_pr_number' };

  const baseSha = str(pr.base.sha);
  const headSha = str(pr.head.sha);
  if (!SHA_PATTERN.test(baseSha) || !SHA_PATTERN.test(headSha)) return { status: 'invalid', reason: 'invalid_sha' };

  if (str(pr.state) !== 'open') return { status: 'ignored', reason: 'pr_not_open' };

  const headRepo = isObject(pr.head.repo) ? str(pr.head.repo.full_name).toLowerCase() : '';
  const isFork = headRepo === '' || headRepo !== repository || pr.head.repo.fork === true;
  if (isFork && !config.allowForkPrs) return { status: 'ignored', reason: 'fork_pr_blocked' };

  const normalised = { repository, prNumber, headSha: headSha.toLowerCase() };
  return {
    status: 'accepted',
    run: {
      reviewRunId: makeReviewRunId({ ...normalised, configVersion: config.configVersion }),
      repository,
      prNumber,
      baseSha: baseSha.toLowerCase(),
      headSha: normalised.headSha,
      action,
      isFork,
    },
  };
}
