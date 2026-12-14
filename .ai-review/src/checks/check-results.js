/**
 * Deterministic check ingestion (SOW module 3).
 *
 * The pilot repository's own CI steps (tests, lint, type-check, ESLint, Semgrep,
 * CodeQL, secret/dependency scanning...) keep running exactly as they do today.
 * This module consumes their outcome and, where available, their report, and
 * turns them into one of five honest states:
 *
 *   clean       the tool ran, reported nothing, and its step succeeded
 *   findings    the tool ran and reported findings
 *   failed      the step failed, was cancelled, or its report was unreadable
 *   skipped     the step was skipped
 *   unavailable the tool reported success but produced no report we can verify
 *
 * A failure or missing report is NEVER reported as clean (SOW 4.2).
 */
import path from 'node:path';
import { createFinding } from '../findings/model.js';

export const CHECK_STATUS = Object.freeze(['clean', 'findings', 'failed', 'skipped', 'unavailable']);
export const CHECK_KINDS = Object.freeze(['eslint-json', 'sarif', 'exit-code']);
const MAX_FINDINGS_PER_TOOL = 200;

/** Thrown internally for unreadable reports. */
class ReportError extends Error {}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function relativise(filePath, rootDir) {
  if (typeof filePath !== 'string' || filePath.length === 0) return null;
  let p = filePath.replace(/^file:\/\//, '');
  if (path.isAbsolute(p)) {
    const rel = path.relative(rootDir, p);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null; // outside the repository
    p = rel;
  }
  return toPosix(p).replace(/^\.\//, '');
}

function scannerFinding(tool, o, headSha) {
  return createFinding({
    source: 'scanner',
    sourceName: tool,
    ruleId: o.ruleId,
    category: o.category,
    severity: o.severity,
    confidence: 'high',
    filePath: o.filePath,
    startLine: o.startLine,
    endLine: o.endLine && o.endLine !== o.startLine ? o.endLine : undefined,
    title: o.ruleId ? `${tool}: ${o.ruleId}` : `${tool} finding`,
    description: o.message || 'Reported by a deterministic check.',
    impact: `Reported by ${tool}${o.ruleId ? ` (rule ${o.ruleId})` : ''}.`,
    evidence: o.ruleId ? `Rule ${o.ruleId}` : 'Tool output',
    suggestedFix: `See the ${tool} rule documentation${o.ruleId ? ` for ${o.ruleId}` : ''}.`,
    validationGuidance: `Re-run ${tool} after the change.`,
    toolSeverity: o.toolSeverity,
    headSha,
  });
}

/** @returns {Readonly<import('../findings/model.js').ReviewFinding>[]} */
function parseEslint(reportText, { name, headSha, rootDir }) {
  let data;
  try {
    data = JSON.parse(reportText);
  } catch {
    throw new ReportError('invalid_json');
  }
  if (!Array.isArray(data)) throw new ReportError('unexpected_shape');
  const out = [];
  for (const file of data) {
    if (typeof file !== 'object' || file === null || !Array.isArray(file.messages)) throw new ReportError('unexpected_shape');
    const rel = relativise(file.filePath, rootDir);
    if (rel === null) continue;
    for (const m of file.messages) {
      const fatal = m.fatal === true;
      out.push(
        scannerFinding(name, {
          ruleId: m.ruleId ?? (fatal ? 'parse-error' : undefined),
          category: 'standards',
          severity: m.severity === 2 || fatal ? 'medium' : 'low',
          toolSeverity: m.severity === 2 || fatal ? 'error' : 'warning',
          filePath: rel,
          startLine: Number.isInteger(m.line) && m.line > 0 ? m.line : undefined,
          endLine: Number.isInteger(m.endLine) ? m.endLine : undefined,
          message: String(m.message ?? ''),
        }, headSha),
      );
      if (out.length >= MAX_FINDINGS_PER_TOOL) return out;
    }
  }
  return out;
}

const SARIF_LEVEL = { error: ['high', 'error'], warning: ['medium', 'warning'], note: ['low', 'note'], none: ['informational', 'none'] };

/** @returns {Readonly<import('../findings/model.js').ReviewFinding>[]} */
function parseSarif(reportText, { name, headSha, rootDir }) {
  let data;
  try {
    data = JSON.parse(reportText);
  } catch {
    throw new ReportError('invalid_json');
  }
  if (typeof data !== 'object' || data === null || !Array.isArray(data.runs)) throw new ReportError('unexpected_shape');
  const out = [];
  for (const run of data.runs) {
    const tool = typeof run?.tool?.driver?.name === 'string' ? run.tool.driver.name : name;
    for (const r of Array.isArray(run?.results) ? run.results : []) {
      const loc = r.locations?.[0]?.physicalLocation;
      const rel = relativise(loc?.artifactLocation?.uri, rootDir);
      const [severity, toolSeverity] = SARIF_LEVEL[r.level] ?? SARIF_LEVEL.warning;
      out.push(
        scannerFinding(tool, {
          ruleId: typeof r.ruleId === 'string' ? r.ruleId : undefined,
          category: 'security',
          severity,
          toolSeverity,
          ...(rel ? { filePath: rel } : {}),
          startLine: Number.isInteger(loc?.region?.startLine) ? loc.region.startLine : undefined,
          endLine: Number.isInteger(loc?.region?.endLine) ? loc.region.endLine : undefined,
          message: String(r.message?.text ?? ''),
        }, headSha),
      );
      if (out.length >= MAX_FINDINGS_PER_TOOL) return out;
    }
  }
  return out;
}

/**
 * @typedef {object} ToolExecution
 * @property {string} name
 * @property {string} kind
 * @property {'clean'|'findings'|'failed'|'skipped'|'unavailable'} status
 * @property {string} [errorCode]
 * @property {number} findingCount
 */

/**
 * Evaluate one check from its CI outcome and optional report.
 *
 * @param {{name: string, kind: string, outcome?: string, reportText?: string | null}} check
 *   outcome is the CI step outcome: success | failure | cancelled | skipped
 * @param {{headSha: string, rootDir?: string}} context
 * @returns {{execution: ToolExecution, findings: Readonly<import('../findings/model.js').ReviewFinding>[]}}
 */
export function evaluateCheck(check, { headSha, rootDir = process.cwd() }) {
  const { name, kind, outcome, reportText = null } = check;
  const done = (status, findings = [], errorCode) => ({
    execution: { name, kind, status, ...(errorCode ? { errorCode } : {}), findingCount: findings.length },
    findings,
  });

  if (!CHECK_KINDS.includes(kind)) return done('failed', [], 'unsupported_kind');
  if (outcome === 'skipped') return done('skipped');
  if (outcome === 'cancelled') return done('failed', [], 'cancelled');

  if (kind === 'exit-code') {
    if (outcome === 'success') return done('clean');
    if (outcome === 'failure') {
      const f = createFinding({
        source: /test/i.test(name) ? 'test' : 'scanner',
        sourceName: name,
        category: /test/i.test(name) ? 'testing' : 'standards',
        severity: 'high',
        confidence: 'high',
        title: `${name} failed`,
        description: `The ${name} step failed in CI.`,
        impact: 'A required quality signal is failing for this commit.',
        evidence: `CI step outcome: failure`,
        suggestedFix: `Open the workflow log for ${name} and fix the reported failure.`,
        validationGuidance: `Re-run ${name}.`,
        headSha,
      });
      return done('failed', [f], 'step_failed');
    }
    return done('unavailable', [], 'outcome_unknown');
  }

  if (reportText === null || reportText === undefined || reportText.length === 0) {
    return outcome === 'failure' ? done('failed', [], 'no_report') : done('unavailable', [], 'report_missing');
  }
  let findings;
  try {
    findings = (kind === 'eslint-json' ? parseEslint : parseSarif)(reportText, { name, headSha, rootDir });
  } catch (err) {
    if (err instanceof ReportError) return done('failed', [], `report_${err.message}`);
    throw err;
  }
  if (findings.length > 0) return done('findings', findings);
  return outcome === 'failure' ? done('failed', [], 'step_failed_without_findings') : done('clean');
}
