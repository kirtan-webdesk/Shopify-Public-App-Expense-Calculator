/**
 * Minimal GitHub REST client built on fetch (no SDK dependency).
 *
 * - The token is held in a closure, never stored on an enumerable property and
 *   never included in errors or logs.
 * - Calls use bounded retries with backoff + jitter for 5xx / secondary rate limits.
 * - Responses are treated as untrusted input; callers validate shapes.
 */
import { withRetry } from '../ai/retry.js';
import { AiProviderError } from '../ai/errors.js';

const API = 'https://api.github.com';

/** Controlled error for failed GitHub calls. `status` is the HTTP status (0 = network). */
export class GitHubApiError extends Error {
  /**
   * @param {string} operation short operation name (no URLs with tokens, no bodies)
   * @param {number} status
   */
  constructor(operation, status) {
    super(`GitHub API ${operation} failed (HTTP ${status})`);
    this.name = 'GitHubApiError';
    this.operation = operation;
    this.status = status;
  }
}

function parseNext(link) {
  if (typeof link !== 'string') return null;
  const m = /<([^>]+)>;\s*rel="next"/.exec(link);
  if (!m) return null;
  try {
    const url = new URL(m[1]);
    return url.origin === API ? url.toString() : null; // never follow a redirect off api.github.com
  } catch {
    return null;
  }
}

/**
 * @param {{
 *   token: string,
 *   repository: string,
 *   fetchImpl?: typeof fetch,
 *   retry?: Parameters<typeof withRetry>[1],
 *   maxPages?: number
 * }} options
 */
export function createGitHubClient({ token, repository, fetchImpl = fetch, retry = {}, maxPages = 30 }) {
  if (!/^(?!\.{1,2}\/)[A-Za-z0-9_.-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/.test(repository)) throw new TypeError('invalid repository');

  async function request(operation, method, url, body) {
    const attempt = async () => {
      let res;
      try {
        res = await fetchImpl(url, {
          method,
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${token}`,
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'ai-code-review-bot',
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch {
        throw new AiProviderError('outage', `${operation}: network error`);
      }
      if (res.status === 429 || (res.status === 403 && res.headers.get('retry-after'))) {
        const retryAfter = Number(res.headers.get('retry-after'));
        throw new AiProviderError('rate_limit', `${operation}: rate limited`, { retryAfterMs: Number.isFinite(retryAfter) ? retryAfter * 1000 : undefined });
      }
      if (res.status >= 500) throw new AiProviderError('outage', `${operation}: server error ${res.status}`);
      if (!res.ok) throw new GitHubApiError(operation, res.status);
      return res;
    };
    try {
      const { value } = await withRetry(attempt, { maxAttempts: 3, baseDelayMs: 400, maxDelayMs: 4000, ...retry });
      return value;
    } catch (err) {
      if (err instanceof GitHubApiError) throw err;
      throw new GitHubApiError(operation, err instanceof AiProviderError && err.code === 'outage' ? 503 : 429);
    }
  }

  async function json(operation, method, url, body) {
    const res = await request(operation, method, url, body);
    if (res.status === 204) return null;
    try {
      return await res.json();
    } catch {
      throw new GitHubApiError(`${operation} (invalid JSON)`, res.status);
    }
  }

  async function paginate(operation, path) {
    const items = [];
    let url = `${API}${path}${path.includes('?') ? '&' : '?'}per_page=100`;
    for (let page = 0; page < maxPages && url; page += 1) {
      const res = await request(operation, 'GET', url);
      let data;
      try {
        data = await res.json();
      } catch {
        throw new GitHubApiError(`${operation} (invalid JSON)`, res.status);
      }
      if (!Array.isArray(data)) throw new GitHubApiError(`${operation} (unexpected shape)`, res.status);
      items.push(...data);
      url = parseNext(res.headers.get('link'));
    }
    return items;
  }

  const repo = `/repos/${repository}`;
  return {
    /** Current PR state, used for the stale-run check. */
    async getPullRequest(prNumber) {
      const pr = await json('get pull request', 'GET', `${API}${repo}/pulls/${prNumber}`);
      return { headSha: String(pr?.head?.sha ?? '').toLowerCase(), state: pr?.state === 'open' ? 'open' : 'closed' };
    },
    listPullRequestFiles: (prNumber) => paginate('list pull request files', `${repo}/pulls/${prNumber}/files`),
    listIssueComments: (prNumber) => paginate('list comments', `${repo}/issues/${prNumber}/comments`),
    listReviewComments: (prNumber) => paginate('list review comments', `${repo}/pulls/${prNumber}/comments`),
    createIssueComment: (prNumber, body) => json('create comment', 'POST', `${API}${repo}/issues/${prNumber}/comments`, { body }),
    updateIssueComment: (commentId, body) => json('update comment', 'PATCH', `${API}${repo}/issues/comments/${commentId}`, { body }),
    createReviewComment: (prNumber, { commitSha, path, line, startLine, body }) =>
      json('create review comment', 'POST', `${API}${repo}/pulls/${prNumber}/comments`, {
        body, commit_id: commitSha, path, line, side: 'RIGHT', ...(startLine && startLine < line ? { start_line: startLine, start_side: 'RIGHT' } : {}),
      }),
    /**
     * Raw file text at an exact ref, or null when the file does not exist.
     * Used to read repository config from the BASE commit only.
     */
    async getFileText(path, ref) {
      const url = `${API}${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`;
      let data;
      try {
        data = await json('get file', 'GET', url);
      } catch (err) {
        if (err instanceof GitHubApiError && err.status === 404) return null;
        throw err;
      }
      if (data?.type !== 'file' || data.encoding !== 'base64' || typeof data.content !== 'string' || data.size > 100_000) {
        throw new GitHubApiError('get file (unexpected shape)', 200);
      }
      return Buffer.from(data.content, 'base64').toString('utf8');
    },
    createCheckRun: (payload) => json('create check run', 'POST', `${API}${repo}/check-runs`, payload),
    updateCheckRun: (id, payload) => json('update check run', 'PATCH', `${API}${repo}/check-runs/${id}`, payload),
    async listCheckRunsForRef(sha, name) {
      const data = await json('list check runs', 'GET', `${API}${repo}/commits/${sha}/check-runs?check_name=${encodeURIComponent(name)}&per_page=100`);
      return Array.isArray(data?.check_runs) ? data.check_runs : [];
    },
  };
}
