/**
 * Common finding model shared by AI, scanner and test findings (SOW module 5).
 * Severity and confidence are independent. Findings are immutable once created.
 */
import { createHash } from 'node:crypto';
import { redactSecrets } from '../sanitize/secret-detector.js';

export const SEVERITIES = Object.freeze(['critical', 'high', 'medium', 'low', 'informational']);
export const CONFIDENCES = Object.freeze(['high', 'medium', 'low']);
export const CATEGORIES = Object.freeze([
  'bug', 'null_safety', 'validation', 'error_handling', 'async', 'security',
  'performance', 'reliability', 'maintainability', 'testing', 'standards',
]);
export const SOURCES = Object.freeze(['ai', 'scanner', 'test']);

/** Higher number = more severe. */
export function severityRank(severity) {
  const i = SEVERITIES.indexOf(severity);
  return i === -1 ? 0 : SEVERITIES.length - i;
}

/** Higher number = more confident. */
export function confidenceRank(confidence) {
  const i = CONFIDENCES.indexOf(confidence);
  return i === -1 ? 0 : CONFIDENCES.length - i;
}

const LIMITS = { title: 200, description: 2000, impact: 1500, evidence: 2000, suggestedFix: 2000, validationGuidance: 1500, filePath: 500 };

/** Remove control characters (keep newline/tab), redact secrets, cap length. */
function clean(value, max) {
  const text = String(value ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
  const redacted = redactSecrets(text).text;
  return redacted.length > max ? `${redacted.slice(0, max - 1)}…` : redacted;
}

function normaliseForId(s) {
  return String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Stable finding id: the same finding on the same commit always gets the same id,
 * so reruns and retries can be matched (idempotent updates, feedback association).
 *
 * @param {{source: string, sourceName: string, ruleId?: string, filePath?: string, startLine?: number, category: string, title: string, headSha: string}} f
 * @returns {string}
 */
export function makeFindingId(f) {
  const key = [f.source, normaliseForId(f.sourceName), normaliseForId(f.ruleId), f.filePath ?? '', f.startLine ?? '', f.category, normaliseForId(f.title), f.headSha.toLowerCase()].join('|');
  return `f_${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
}

/**
 * @typedef {object} ReviewFinding
 * @property {string} id
 * @property {'ai'|'scanner'|'test'} source
 * @property {string} sourceName tool name, or provider/model for AI
 * @property {string} [ruleId]
 * @property {string} category
 * @property {'critical'|'high'|'medium'|'low'|'informational'} severity
 * @property {'high'|'medium'|'low'} confidence
 * @property {string} [filePath]
 * @property {number} [startLine]
 * @property {number} [endLine]
 * @property {string} title
 * @property {string} description
 * @property {string} impact
 * @property {string} evidence
 * @property {string} suggestedFix
 * @property {string} validationGuidance
 * @property {string} headSha
 * @property {string} [reviewRunId]
 * @property {string} [toolSeverity] the original severity label reported by a scanner
 * @property {boolean} [touchesChangedLines] AI/scanner location overlaps added lines
 * @property {{source: string, sourceName: string, ruleId?: string, severity: string}[]} [relatedSources] merged duplicates
 */

/**
 * Create a validated, immutable finding.
 *
 * @param {Partial<ReviewFinding> & {source: string, sourceName: string, category: string, severity: string, confidence: string, title: string, headSha: string}} input
 * @returns {Readonly<ReviewFinding>}
 * @throws {TypeError} when a required enum value is invalid
 */
export function createFinding(input) {
  if (!SOURCES.includes(input.source)) throw new TypeError('invalid finding source');
  if (!SEVERITIES.includes(input.severity)) throw new TypeError('invalid finding severity');
  if (!CONFIDENCES.includes(input.confidence)) throw new TypeError('invalid finding confidence');
  if (typeof input.headSha !== 'string' || !/^[0-9a-f]{40}$/i.test(input.headSha)) throw new TypeError('invalid head sha');
  if (typeof input.category !== 'string' || input.category.length === 0) throw new TypeError('invalid finding category');

  const hasFile = typeof input.filePath === 'string' && input.filePath.length > 0;
  const finding = {
    source: input.source,
    sourceName: clean(input.sourceName, 120),
    ...(input.ruleId ? { ruleId: clean(input.ruleId, 200) } : {}),
    category: input.category,
    severity: input.severity,
    confidence: input.confidence,
    ...(hasFile ? { filePath: clean(input.filePath, LIMITS.filePath) } : {}),
    ...(hasFile && Number.isInteger(input.startLine) ? { startLine: input.startLine } : {}),
    ...(hasFile && Number.isInteger(input.endLine) ? { endLine: input.endLine } : {}),
    title: clean(input.title, LIMITS.title),
    description: clean(input.description, LIMITS.description),
    impact: clean(input.impact, LIMITS.impact),
    evidence: clean(input.evidence, LIMITS.evidence),
    suggestedFix: clean(input.suggestedFix, LIMITS.suggestedFix),
    validationGuidance: clean(input.validationGuidance, LIMITS.validationGuidance),
    headSha: input.headSha.toLowerCase(),
    ...(input.reviewRunId ? { reviewRunId: input.reviewRunId } : {}),
    ...(input.toolSeverity ? { toolSeverity: clean(input.toolSeverity, 60) } : {}),
    ...(typeof input.touchesChangedLines === 'boolean' ? { touchesChangedLines: input.touchesChangedLines } : {}),
  };
  finding.id = makeFindingId(finding);
  return Object.freeze(finding);
}

/** Sort comparator: most severe, then most confident, then stable by location/id. */
export function compareFindings(a, b) {
  return (
    severityRank(b.severity) - severityRank(a.severity) ||
    confidenceRank(b.confidence) - confidenceRank(a.confidence) ||
    (a.filePath ?? '').localeCompare(b.filePath ?? '') ||
    (a.startLine ?? 0) - (b.startLine ?? 0) ||
    a.id.localeCompare(b.id)
  );
}
