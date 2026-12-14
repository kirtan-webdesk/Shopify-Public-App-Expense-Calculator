/**
 * Developer feedback on findings (SOW module 7).
 *
 * Mechanism: a trusted team member replies to the bot with
 *   /ai-review feedback <finding-id> <state> [free-text note]
 * on the pull request. Parsing is strict; anything else is ignored.
 * The note is NOT stored or logged (it may contain code or secrets); only that
 * a note existed is recorded.
 */
import { extractFindingIds } from '../publish/render.js';

export const FEEDBACK_STATES = Object.freeze(['valid', 'fixed', 'false_positive', 'duplicate', 'not_applicable', 'needs_investigation']);
const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const COMMAND = /^\/ai-review[ \t]+feedback[ \t]+(f_[0-9a-f]{12})[ \t]+([a-z_]+)(?:[ \t]+(\S.*))?$/m;

/**
 * Parse a comment body.
 *
 * @param {unknown} body
 * @returns {{ok: true, findingId: string, state: string, hasNote: boolean} | {ok: false, reason: 'not_a_command'|'unknown_state'}}
 */
export function parseFeedbackCommand(body) {
  if (typeof body !== 'string' || body.length > 5000) return { ok: false, reason: 'not_a_command' };
  const m = COMMAND.exec(body);
  if (!m) return { ok: false, reason: 'not_a_command' };
  if (!FEEDBACK_STATES.includes(m[2])) return { ok: false, reason: 'unknown_state' };
  return { ok: true, findingId: m[1], state: m[2], hasNote: m[3] !== undefined };
}

/**
 * Validate a comment event and, if it is legitimate feedback, return a record.
 *
 * @param {{eventName: string, payload: any}} event issue_comment or pull_request_review_comment
 * @param {import('../config/config.js').ReviewConfig} config
 * @param {{knownFindingIds: ReadonlySet<string>}} context ids the bot actually published on this PR
 * @param {() => Date} [now]
 * @returns {{status: 'recorded', record: object} | {status: 'ignored', reason: string}}
 */
export function processFeedbackEvent({ eventName, payload }, config, { knownFindingIds }, now = () => new Date()) {
  if (eventName !== 'issue_comment' && eventName !== 'pull_request_review_comment') return { status: 'ignored', reason: 'unsupported_event' };
  if (payload?.action !== 'created') return { status: 'ignored', reason: 'unsupported_action' };

  const repository = String(payload?.repository?.full_name ?? '').toLowerCase();
  if (!config.repositories.includes(repository)) return { status: 'ignored', reason: 'repository_not_allowed' };

  const isPr = eventName === 'pull_request_review_comment' || payload?.issue?.pull_request !== undefined;
  if (!isPr) return { status: 'ignored', reason: 'not_a_pull_request' };

  const comment = payload?.comment;
  if (comment?.user?.type === 'Bot') return { status: 'ignored', reason: 'bot_author' };
  if (!TRUSTED_ASSOCIATIONS.has(comment?.author_association)) return { status: 'ignored', reason: 'author_not_trusted' };

  const cmd = parseFeedbackCommand(comment?.body);
  if (!cmd.ok) return { status: 'ignored', reason: cmd.reason };
  if (!knownFindingIds.has(cmd.findingId)) return { status: 'ignored', reason: 'unknown_finding' };

  const prNumber = eventName === 'issue_comment' ? payload.issue.number : payload.pull_request?.number;
  return {
    status: 'recorded',
    record: {
      findingId: cmd.findingId,
      state: cmd.state,
      hasNote: cmd.hasNote,
      repository,
      prNumber: Number.isInteger(prNumber) ? prNumber : null,
      actorId: Number.isInteger(comment?.user?.id) ? comment.user.id : null,
      recordedAt: now().toISOString(),
    },
  };
}

/** Ids the bot published, gathered from its own comments (markers are only trusted on bot-authored comments). */
export function collectKnownFindingIds(comments) {
  const ids = new Set();
  for (const c of comments) {
    if (c?.user?.type !== 'Bot') continue;
    for (const id of extractFindingIds(c.body)) ids.add(id);
  }
  return ids;
}
