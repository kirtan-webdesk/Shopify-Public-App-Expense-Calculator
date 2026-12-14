/**
 * Deduplication: findings that describe the same problem at (nearly) the same
 * place are grouped into one, so the PR is not spammed when a scanner and the AI
 * (or two scanners) report the same thing. Related reports are linked, not lost.
 */
import { compareFindings, confidenceRank, severityRank } from './model.js';

const NEAR_LINES = 2;
const MAX_FINDINGS = 500;

function tokens(title) {
  return new Set(String(title).toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 2));
}

function jaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  return inter / (a.size + b.size - inter);
}

function rangesNear(a, b) {
  const aEnd = a.endLine ?? a.startLine;
  const bEnd = b.endLine ?? b.startLine;
  return a.startLine <= bEnd + NEAR_LINES && b.startLine <= aEnd + NEAR_LINES;
}

function sameProblem(a, b, ta, tb) {
  if (a.id === b.id) return true;
  if (a.filePath !== undefined || b.filePath !== undefined) {
    if (a.filePath !== b.filePath || a.startLine === undefined || b.startLine === undefined) return false;
    if (!rangesNear(a, b)) return false;
    if (a.ruleId && b.ruleId && a.sourceName === b.sourceName && a.ruleId === b.ruleId) return true;
    const sim = jaccard(ta, tb);
    return sim >= 0.5 || (a.category === b.category && sim >= 0.25);
  }
  return a.sourceName === b.sourceName && (a.ruleId ?? '') === (b.ruleId ?? '') && a.title.toLowerCase() === b.title.toLowerCase();
}

/** Deterministic checks outrank AI; then severity; then confidence. */
function representativeOrder(a, b) {
  const det = (f) => (f.source === 'ai' ? 0 : 1);
  return det(b) - det(a) || severityRank(b.severity) - severityRank(a.severity) || confidenceRank(b.confidence) - confidenceRank(a.confidence) || a.id.localeCompare(b.id);
}

/**
 * @param {readonly Readonly<import('./model.js').ReviewFinding>[]} findings
 * @returns {{findings: Readonly<import('./model.js').ReviewFinding>[], mergedCount: number}}
 */
export function dedupeFindings(findings) {
  const list = [...findings].sort(compareFindings).slice(0, MAX_FINDINGS);
  const toks = list.map((f) => tokens(f.title));
  const parent = list.map((_, i) => i);
  const find = (i) => {
    let r = i;
    while (parent[r] !== r) r = parent[r];
    parent[i] = r;
    return r;
  };

  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      if (find(i) !== find(j) && sameProblem(list[i], list[j], toks[i], toks[j])) parent[find(j)] = find(i);
    }
  }

  const groups = new Map();
  list.forEach((f, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(f);
  });

  const out = [];
  let mergedCount = 0;
  for (const group of groups.values()) {
    group.sort(representativeOrder);
    const [rep, ...rest] = group;
    mergedCount += rest.length;
    if (rest.length === 0) {
      out.push(rep);
      continue;
    }
    const seen = new Set();
    const related = [];
    for (const r of rest) {
      const key = `${r.source}|${r.sourceName}|${r.ruleId ?? ''}`;
      if (seen.has(key) || (r.source === rep.source && r.sourceName === rep.sourceName && (r.ruleId ?? '') === (rep.ruleId ?? ''))) continue;
      seen.add(key);
      related.push({ source: r.source, sourceName: r.sourceName, ...(r.ruleId ? { ruleId: r.ruleId } : {}), severity: r.severity });
    }
    out.push(Object.freeze({ ...rep, ...(related.length > 0 ? { relatedSources: related } : {}) }));
  }
  out.sort(compareFindings);
  return { findings: out, mergedCount };
}
