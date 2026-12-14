/**
 * Stale-run detection. A run is stale when the pull request has moved on to a
 * different head commit (or is no longer open) since the run started. Stale runs
 * must not publish results as if they were current (SOW module 1).
 */

/**
 * @typedef {object} CurrentPullRequest
 * @property {string} headSha
 * @property {string} state 'open' | 'closed'
 */

/**
 * @param {{headSha: string}} run
 * @param {CurrentPullRequest} current freshly fetched PR state
 * @returns {{stale: boolean, reason?: 'superseded' | 'not_open'}}
 */
export function checkStale(run, current) {
  if (current.state !== 'open') return { stale: true, reason: 'not_open' };
  if (current.headSha.toLowerCase() !== run.headSha.toLowerCase()) return { stale: true, reason: 'superseded' };
  return { stale: false };
}

/** Thrown when a run is stale and publishing must stop. */
export class StaleRunError extends Error {
  /** @param {'superseded' | 'not_open'} reason */
  constructor(reason) {
    super(`Run is stale (${reason}); results were not published`);
    this.name = 'StaleRunError';
    this.reason = reason;
  }
}
