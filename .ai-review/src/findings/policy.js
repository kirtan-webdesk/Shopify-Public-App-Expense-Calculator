/**
 * Finding policy: decides what is published, where, and whether anything may
 * block a merge.
 *
 *  - AI findings below the confidence threshold are suppressed (and counted).
 *  - Deterministic (scanner/test) findings are never dropped by the AI threshold.
 *  - Inline comments only for findings whose whole range is visible in the diff;
 *    everything else goes in the summary.
 *  - Inline comments are capped; the overflow stays in the summary.
 *  - AI-only findings are advisory: `isBlocking` is hard-wired false for them
 *    (SOW module 5 business rules, pilot advisory mode).
 */
import { SEVERITIES, compareFindings, confidenceRank } from './model.js';

/**
 * @typedef {object} PolicyOptions
 * @property {'low'|'medium'|'high'} confidenceThreshold minimum confidence for AI findings
 * @property {number} maxInlineComments
 * @property {readonly string[]} [blockingSources] deterministic source names allowed to block (default none)
 * @property {readonly string[]} [blockingSeverities] severities that may block (default critical, high)
 */

/**
 * Whether a finding may fail a required check. AI findings can never block.
 *
 * @param {Readonly<import('./model.js').ReviewFinding>} finding
 * @param {PolicyOptions} options
 * @returns {boolean}
 */
export function isBlocking(finding, options) {
  if (finding.source === 'ai') return false;
  const sources = options.blockingSources ?? [];
  const severities = options.blockingSeverities ?? ['critical', 'high'];
  return sources.includes(finding.sourceName) && severities.includes(finding.severity);
}

function inlineEligible(finding, filesByPath) {
  if (finding.filePath === undefined || finding.startLine === undefined) return false;
  const file = filesByPath.get(finding.filePath);
  if (!file) return false;
  const end = finding.endLine ?? finding.startLine;
  for (let n = finding.startLine; n <= end; n += 1) if (!file.visibleLines.has(n)) return false;
  return true;
}

/**
 * @param {readonly Readonly<import('./model.js').ReviewFinding>[]} findings deduplicated findings
 * @param {import('../sanitize/sanitizer.js').SanitizedFile[]} files sanitized files (for diff locations)
 * @param {PolicyOptions} options
 * @returns {{
 *   inline: Readonly<import('./model.js').ReviewFinding>[],
 *   summary: {finding: Readonly<import('./model.js').ReviewFinding>, reason: string}[],
 *   suppressed: {finding: Readonly<import('./model.js').ReviewFinding>, reason: string}[],
 *   counts: Record<string, number>
 * }}
 */
export function applyPolicy(findings, files, options) {
  const filesByPath = new Map(files.map((f) => [f.path, f]));
  const threshold = confidenceRank(options.confidenceThreshold);
  const suppressed = [];
  const summary = [];
  const candidates = [];

  for (const f of [...findings].sort(compareFindings)) {
    if (f.source === 'ai' && confidenceRank(f.confidence) < threshold) {
      suppressed.push({ finding: f, reason: 'below_confidence_threshold' });
    } else if (f.source === 'ai' && f.touchesChangedLines === false) {
      summary.push({ finding: f, reason: 'unchanged_context_only' });
    } else if (f.severity === 'informational') {
      summary.push({ finding: f, reason: 'informational' });
    } else if (!inlineEligible(f, filesByPath)) {
      summary.push({ finding: f, reason: 'no_valid_diff_location' });
    } else {
      candidates.push(f);
    }
  }

  const cap = Math.max(0, options.maxInlineComments);
  const inline = candidates.slice(0, cap);
  for (const f of candidates.slice(cap)) summary.push({ finding: f, reason: 'inline_cap' });

  const counts = Object.fromEntries(SEVERITIES.map((s) => [s, 0]));
  for (const f of inline) counts[f.severity] += 1;
  for (const s of summary) counts[s.finding.severity] += 1;

  summary.sort((a, b) => compareFindings(a.finding, b.finding));
  return { inline, summary, suppressed, counts };
}
