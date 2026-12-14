/**
 * Parser for the per-file unified-diff `patch` string returned by the GitHub
 * "list pull request files" API (hunks only, no ---/+++ file headers).
 *
 * The parser is strict: hunk line counts must match their headers. A patch that
 * does not parse cleanly is rejected so we never reason about line numbers we
 * cannot trust.
 */

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/** Thrown for patches that are not valid unified-diff hunks. */
export class PatchParseError extends Error {
  /** @param {string} code */
  constructor(code) {
    super(`Unparseable patch: ${code}`);
    this.name = 'PatchParseError';
    this.code = code;
  }
}

/**
 * @typedef {object} DiffLine
 * @property {'add'|'del'|'ctx'} type
 * @property {number | null} oldLine line number in the base file (null for additions)
 * @property {number | null} newLine line number in the head file (null for deletions)
 * @property {string} text line content without the leading diff marker
 */

/**
 * @typedef {object} Hunk
 * @property {string} header the raw `@@ ... @@` line (may contain source text)
 * @property {number} oldStart
 * @property {number} oldLines
 * @property {number} newStart
 * @property {number} newLines
 * @property {DiffLine[]} lines
 */

/**
 * Parse a GitHub file patch.
 *
 * @param {string} patch
 * @returns {{hunks: Hunk[], visibleLines: Set<number>, addedLines: Set<number>}}
 *   visibleLines: head-file line numbers shown in the diff (added + context);
 *   addedLines: head-file line numbers that were added.
 * @throws {PatchParseError}
 */
export function parsePatch(patch) {
  if (typeof patch !== 'string' || patch.length === 0) throw new PatchParseError('empty_patch');

  /** @type {Hunk[]} */
  const hunks = [];
  const visibleLines = new Set();
  const addedLines = new Set();
  let cur = null;
  let oldNo = 0;
  let newNo = 0;
  let oldLeft = 0;
  let newLeft = 0;

  const closeHunk = () => {
    if (cur && (oldLeft !== 0 || newLeft !== 0)) throw new PatchParseError('hunk_count_mismatch');
  };

  for (const raw of patch.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const header = HUNK_HEADER.exec(line);
    if (header) {
      closeHunk();
      const oldLines = header[2] === undefined ? 1 : Number(header[2]);
      const newLines = header[4] === undefined ? 1 : Number(header[4]);
      cur = { header: line, oldStart: Number(header[1]), oldLines, newStart: Number(header[3]), newLines, lines: [] };
      hunks.push(cur);
      oldNo = cur.oldStart;
      newNo = cur.newStart;
      oldLeft = oldLines;
      newLeft = newLines;
      continue;
    }
    if (!cur) {
      if (line === '') continue;
      throw new PatchParseError('content_before_first_hunk');
    }
    if (line.startsWith('\\')) continue; // "\ No newline at end of file"

    const complete = oldLeft === 0 && newLeft === 0;
    if (line === '' && complete) continue; // trailing newline

    const marker = line === '' ? ' ' : line[0];
    const text = line === '' ? '' : line.slice(1);
    if (marker === '+') {
      if (newLeft <= 0) throw new PatchParseError('hunk_count_mismatch');
      cur.lines.push({ type: 'add', oldLine: null, newLine: newNo, text });
      visibleLines.add(newNo);
      addedLines.add(newNo);
      newNo += 1;
      newLeft -= 1;
    } else if (marker === '-') {
      if (oldLeft <= 0) throw new PatchParseError('hunk_count_mismatch');
      cur.lines.push({ type: 'del', oldLine: oldNo, newLine: null, text });
      oldNo += 1;
      oldLeft -= 1;
    } else if (marker === ' ') {
      if (oldLeft <= 0 || newLeft <= 0) throw new PatchParseError('hunk_count_mismatch');
      cur.lines.push({ type: 'ctx', oldLine: oldNo, newLine: newNo, text });
      visibleLines.add(newNo);
      oldNo += 1;
      newNo += 1;
      oldLeft -= 1;
      newLeft -= 1;
    } else {
      throw new PatchParseError('unknown_line_marker');
    }
  }
  closeHunk();
  if (hunks.length === 0) throw new PatchParseError('no_hunks');
  return { hunks, visibleLines, addedLines };
}
