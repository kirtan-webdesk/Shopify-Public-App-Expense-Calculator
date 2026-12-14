/**
 * Input sanitizer: turns the raw changed-file list into the minimal, safe set of
 * content that may be analysed or sent to an AI provider.
 *
 * Guarantees (each covered by tests):
 *  - excluded/sensitive paths are dropped BEFORE their content is read;
 *  - detected secrets are redacted in place (line numbers are preserved) and
 *    only a safe event (path, line, rule) is recorded, never the value;
 *  - a file with a private key or many secrets is omitted entirely;
 *  - file-count, per-file and total byte budgets are enforced;
 *  - every file that was not analysed is listed with a reason, so a skipped file
 *    is never represented as reviewed.
 */
import { parsePatch, PatchParseError } from '../diff/parse-patch.js';
import { evaluatePath, PATH_REASONS } from './path-policy.js';
import { redactSecrets } from './secret-detector.js';

/** Skip reasons that are not path-policy reasons. */
export const SKIP_REASONS = Object.freeze({
  DELETED: 'deleted_file',
  RENAME_ONLY: 'rename_only',
  NO_PATCH: 'no_patch',
  UNPARSEABLE: 'unparseable_patch',
  TOO_LARGE: 'file_too_large',
  FILE_LIMIT: 'file_limit',
  DIFF_BUDGET: 'diff_budget',
  SECRET: 'secret_detected',
  UNSUPPORTED_STATUS: 'unsupported_status',
});

/**
 * Reasons where nothing reviewable was lost (the file is out of scope by design).
 * Everything else is a coverage gap and makes the review "partial".
 */
const EXPECTED_EXCLUSIONS = new Set([
  PATH_REASONS.SENSITIVE,
  PATH_REASONS.DEPENDENCY,
  PATH_REASONS.BUILD_OUTPUT,
  PATH_REASONS.GENERATED,
  PATH_REASONS.LOCKFILE,
  PATH_REASONS.BINARY,
  PATH_REASONS.CONFIG_EXCLUDED,
  PATH_REASONS.NOT_INCLUDED,
  SKIP_REASONS.DELETED,
  SKIP_REASONS.RENAME_ONLY,
]);

const SUPPORTED_STATUS = new Set(['added', 'modified', 'renamed', 'changed', 'copied']);

/**
 * @typedef {object} ChangedFile
 * @property {string} path
 * @property {string} [previousPath]
 * @property {string} status added|modified|removed|renamed|copied|changed|unchanged
 * @property {string | null} patch
 * @property {number} [changes]
 */

/**
 * @typedef {object} SanitizedFile
 * @property {string} path
 * @property {string} [previousPath]
 * @property {string} status
 * @property {import('../diff/parse-patch.js').Hunk[]} hunks hunks with secrets redacted
 * @property {Set<number>} visibleLines head-file lines visible in the diff
 * @property {Set<number>} addedLines head-file lines added by the PR
 * @property {Map<number, string>} lineText sanitized text of every visible head line
 * @property {number} bytes size of the sanitized patch text
 * @property {number} redactions number of redacted spans in this file
 */

/**
 * @typedef {object} SkippedFile
 * @property {string} path
 * @property {string} reason
 */

/**
 * @typedef {object} Coverage
 * @property {'full'|'partial'|'none'} status
 * @property {number} filesSeen
 * @property {number} filesIncluded
 * @property {number} filesExcludedByPolicy out of scope by design (lockfiles, deps, sensitive...)
 * @property {number} filesSkippedGap files that should have been reviewed but were not
 * @property {number} bytesIncluded
 */

/**
 * @param {import('../diff/parse-patch.js').Hunk[]} hunks
 * @returns {{hunks: import('../diff/parse-patch.js').Hunk[], hits: {line: number | null, rule: string, wholeFile: boolean}[]}}
 */
function redactHunks(hunks) {
  const hits = [];
  const out = hunks.map((h) => {
    const header = redactSecrets(h.header);
    for (const hit of header.hits) hits.push({ line: h.newStart, rule: hit.rule, wholeFile: hit.wholeFile });
    return {
      ...h,
      header: header.text,
      lines: h.lines.map((l) => {
        const r = redactSecrets(l.text);
        for (const hit of r.hits) hits.push({ line: l.newLine ?? l.oldLine, rule: hit.rule, wholeFile: hit.wholeFile });
        return r.hits.length > 0 ? { ...l, text: r.text } : l;
      }),
    };
  });
  return { hunks: out, hits };
}

function patchBytes(hunks) {
  let n = 0;
  for (const h of hunks) {
    n += Buffer.byteLength(h.header) + 1;
    for (const l of h.lines) n += Buffer.byteLength(l.text) + 3;
  }
  return n;
}

/**
 * Sanitize a list of changed files.
 *
 * @param {ChangedFile[]} files
 * @param {{
 *   maxFiles: number, maxDiffBytes: number, maxFileBytes: number, maxSecretEventsPerFile: number,
 *   includePaths?: readonly string[], excludePaths?: readonly string[]
 * }} options
 * @returns {{
 *   files: SanitizedFile[], skipped: SkippedFile[], redactionEvents: {path: string, line: number | null, rule: string}[],
 *   coverage: Coverage
 * }}
 */
export function sanitizeChangedFiles(files, options) {
  const { maxFiles, maxDiffBytes, maxFileBytes, maxSecretEventsPerFile, includePaths = [], excludePaths = [] } = options;
  /** @type {SanitizedFile[]} */
  const included = [];
  /** @type {SkippedFile[]} */
  const skipped = [];
  const redactionEvents = [];
  let totalBytes = 0;

  const skip = (path, reason) => skipped.push({ path, reason });

  for (const file of files) {
    const label = typeof file.path === 'string' ? file.path.slice(0, 300) : '[invalid-path]';

    // 1. Path policy first: sensitive/excluded content is never even parsed.
    const decision = evaluatePath(file.path, { includePaths, excludePaths });
    if (!decision.allowed) {
      skip(label, decision.reason);
      continue;
    }
    const prev = file.previousPath === undefined ? null : evaluatePath(file.previousPath, { includePaths: [], excludePaths: [] });
    if (prev && !prev.allowed && prev.reason === PATH_REASONS.SENSITIVE) {
      skip(decision.path, PATH_REASONS.SENSITIVE);
      continue;
    }

    // 2. Status / patch availability.
    if (file.status === 'removed') {
      skip(decision.path, SKIP_REASONS.DELETED);
      continue;
    }
    if (!SUPPORTED_STATUS.has(file.status)) {
      skip(decision.path, SKIP_REASONS.UNSUPPORTED_STATUS);
      continue;
    }
    if (typeof file.patch !== 'string' || file.patch.length === 0) {
      skip(decision.path, file.status === 'renamed' && !file.changes ? SKIP_REASONS.RENAME_ONLY : SKIP_REASONS.NO_PATCH);
      continue;
    }
    if (Buffer.byteLength(file.patch) > maxFileBytes) {
      skip(decision.path, SKIP_REASONS.TOO_LARGE);
      continue;
    }

    // 3. Parse, then redact secrets.
    let parsed;
    try {
      parsed = parsePatch(file.patch);
    } catch (err) {
      if (err instanceof PatchParseError) {
        skip(decision.path, SKIP_REASONS.UNPARSEABLE);
        continue;
      }
      throw err;
    }
    const { hunks, hits } = redactHunks(parsed.hunks);
    for (const h of hits) redactionEvents.push({ path: decision.path, line: h.line, rule: h.rule });
    if (hits.some((h) => h.wholeFile) || hits.length > maxSecretEventsPerFile) {
      skip(decision.path, SKIP_REASONS.SECRET);
      continue;
    }

    // 4. Budgets (measured on the sanitized size).
    const bytes = patchBytes(hunks);
    if (included.length >= maxFiles) {
      skip(decision.path, SKIP_REASONS.FILE_LIMIT);
      continue;
    }
    if (totalBytes + bytes > maxDiffBytes) {
      skip(decision.path, SKIP_REASONS.DIFF_BUDGET);
      continue;
    }
    totalBytes += bytes;

    const lineText = new Map();
    for (const h of hunks) for (const l of h.lines) if (l.newLine !== null) lineText.set(l.newLine, l.text);

    included.push({
      path: decision.path,
      ...(file.previousPath ? { previousPath: file.previousPath } : {}),
      status: file.status,
      hunks,
      visibleLines: parsed.visibleLines,
      addedLines: parsed.addedLines,
      lineText,
      bytes,
      redactions: hits.length,
    });
  }

  const gaps = skipped.filter((s) => !EXPECTED_EXCLUSIONS.has(s.reason)).length;
  const coverage = {
    status: included.length === 0 ? 'none' : gaps > 0 ? 'partial' : 'full',
    filesSeen: files.length,
    filesIncluded: included.length,
    filesExcludedByPolicy: skipped.length - gaps,
    filesSkippedGap: gaps,
    bytesIncluded: totalBytes,
  };
  return { files: included, skipped, redactionEvents, coverage };
}
