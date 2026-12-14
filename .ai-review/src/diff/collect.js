/**
 * Diff collection: fetch the changed-file list for a pull request through an
 * injected GitHub client and normalise it. No source content is logged.
 */

/** Thrown when the diff cannot be retrieved; AI analysis must stop. */
export class DiffCollectionError extends Error {
  /** @param {string} code @param {Error} [cause] */
  constructor(code, cause) {
    super(`Diff collection failed: ${code}`, cause ? { cause } : undefined);
    this.name = 'DiffCollectionError';
    this.code = code;
  }
}

/** GitHub's list-files API returns at most this many files. */
export const GITHUB_FILE_LIST_LIMIT = 3000;

const KNOWN_STATUS = new Set(['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged']);

/**
 * @typedef {object} GitHubClient
 * @property {(args: {repository: string, prNumber: number}) => Promise<object[]>} listPullRequestFiles
 *   all changed files of the PR (the client handles pagination)
 */

/**
 * Collect and normalise the changed files of a pull request.
 *
 * @param {Pick<GitHubClient, 'listPullRequestFiles'>} client
 * @param {{repository: string, prNumber: number}} run
 * @returns {Promise<{files: import('../sanitize/sanitizer.js').ChangedFile[], listTruncated: boolean}>}
 * @throws {DiffCollectionError}
 */
export async function collectChangedFiles(client, run) {
  let raw;
  try {
    raw = await client.listPullRequestFiles({ repository: run.repository, prNumber: run.prNumber });
  } catch (err) {
    throw new DiffCollectionError('github_request_failed', err instanceof Error ? err : undefined);
  }
  if (!Array.isArray(raw)) throw new DiffCollectionError('unexpected_response');

  const files = raw.map((f) => {
    if (typeof f !== 'object' || f === null || typeof f.filename !== 'string') {
      throw new DiffCollectionError('unexpected_file_entry');
    }
    return {
      path: f.filename,
      ...(typeof f.previous_filename === 'string' ? { previousPath: f.previous_filename } : {}),
      status: KNOWN_STATUS.has(f.status) ? f.status : 'unknown',
      patch: typeof f.patch === 'string' ? f.patch : null,
      changes: Number.isInteger(f.changes) ? f.changes : undefined,
    };
  });
  return { files, listTruncated: raw.length >= GITHUB_FILE_LIST_LIMIT };
}
