/**
 * Renderers for the PR summary, inline comments, and Check Run annotations.
 * All repository-derived text is escaped (see markdown-safe.js).
 */
import { SEVERITIES } from '../findings/model.js';
import { escapeMarkdown, inlineCode, oneLine } from './markdown-safe.js';

export const SUMMARY_MARKER = '<!-- webdesk-ai-review-summary -->';
export const CHECK_NAME = 'AI Code Review (advisory)';
const MAX_SUMMARY_CHARS = 60_000;

const SEVERITY_LABEL = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low', informational: 'Info' };
const OVERALL_LABEL = { complete: 'Completed', partial: 'Completed with partial coverage', incomplete: 'Incomplete', idle: 'No analysis performed' };
const SKIP_LABEL = {
  sensitive_path: 'Sensitive path (never sent)', dependency_dir: 'Dependency folder', build_output: 'Build output', generated_file: 'Generated file',
  lockfile: 'Lockfile', binary_file: 'Binary file', config_excluded: 'Excluded by configuration', not_in_include_paths: 'Outside include paths',
  unsafe_path: 'Unsafe path', deleted_file: 'Deleted file', rename_only: 'Rename only', no_patch: 'No diff available from GitHub',
  unparseable_patch: 'Diff could not be parsed', file_too_large: 'File too large', file_limit: 'File-count limit', diff_budget: 'Total diff budget',
  secret_detected: 'Possible secret detected (omitted)', unsupported_status: 'Unsupported change type',
};

/** Hidden machine-readable marker used for feedback lookup and idempotent updates. */
export function dataMarker({ reviewRunId, headSha, findingIds }) {
  return `<!-- webdesk-ai-review-data ${JSON.stringify({ run: reviewRunId, sha: headSha, findings: findingIds })} -->`;
}

/** Marker placed in every inline comment. */
export function findingMarker(finding) {
  return `<!-- webdesk-ai-finding id=${finding.id} run=${finding.reviewRunId ?? 'none'} sha=${finding.headSha} -->`;
}

/** Extract finding ids from any of our markers in a comment body. */
export function extractFindingIds(body) {
  const ids = new Set();
  for (const m of String(body ?? '').matchAll(/<!-- webdesk-ai-finding id=(f_[0-9a-f]{12}) /g)) ids.add(m[1]);
  const data = /<!-- webdesk-ai-review-data (\{.*?\}) -->/.exec(String(body ?? ''));
  if (data) {
    try {
      for (const id of JSON.parse(data[1]).findings ?? []) if (/^f_[0-9a-f]{12}$/.test(id)) ids.add(id);
    } catch {
      /* marker from an older/foreign format: ignore it, the comment-level markers above still apply */
    }
  }
  return [...ids];
}

function location(f) {
  if (f.filePath === undefined) return '';
  const range = f.startLine === undefined ? '' : f.endLine ? `:${f.startLine}-${f.endLine}` : `:${f.startLine}`;
  return `${inlineCode(`${f.filePath}${range}`)} `;
}

function findingLine(f, note) {
  const src = f.source === 'ai' ? 'AI' : f.sourceName;
  const rule = f.ruleId ? ` · ${inlineCode(f.ruleId, 80)}` : '';
  return `- **${SEVERITY_LABEL[f.severity]}** (confidence: ${f.confidence}) ${location(f)}— ${oneLine(f.title, 140)} · _${oneLine(src, 60)}_${rule} · id ${inlineCode(f.id)}${note ? ` · _${note}_` : ''}`;
}

const REASON_NOTE = {
  no_valid_diff_location: 'no valid diff location, shown here instead of inline',
  inline_cap: 'inline limit reached',
  informational: 'informational',
  unchanged_context_only: 'on unchanged code',
  inline_rejected_by_github: 'GitHub rejected the inline location',
};

/**
 * @typedef {object} SummaryInput
 * @property {import('../github/event-validator.js').ReviewRun} run
 * @property {'complete'|'partial'|'incomplete'|'idle'} overall
 * @property {import('../sanitize/sanitizer.js').Coverage} coverage
 * @property {{path: string, reason: string}[]} skipped
 * @property {boolean} listTruncated
 * @property {import('../checks/check-results.js').ToolExecution[]} tools
 * @property {import('../ai/review.js').AiReviewResult} ai
 * @property {{inline: object[], summary: {finding: object, reason: string}[], suppressed: object[], counts: Record<string, number>}} policy
 * @property {{finding: object, reason: string}[]} [movedToSummary] inline findings GitHub rejected
 * @property {number} durationMs
 * @property {string} [logsUrl] workflow run URL (https only)
 * @property {number} mergedDuplicates
 */

/**
 * Render the PR summary comment / Check Run summary.
 *
 * @param {SummaryInput} s
 * @returns {string} markdown (bounded in size)
 */
export function renderSummary(s) {
  const moved = (s.movedToSummary ?? []).map((m) => ({ finding: m.finding, reason: 'inline_rejected_by_github' }));
  const summaryFindings = [...s.policy.summary, ...moved];
  const all = [...s.policy.inline, ...summaryFindings.map((x) => x.finding)];
  const counts = Object.fromEntries(SEVERITIES.map((sev) => [sev, 0]));
  for (const f of all) counts[f.severity] += 1;
  const ids = all.map((f) => f.id);

  const out = [SUMMARY_MARKER, dataMarker({ reviewRunId: s.run.reviewRunId, headSha: s.run.headSha, findingIds: ids }), ''];
  out.push(`## AI Code Review — ${OVERALL_LABEL[s.overall]}`);
  out.push('');
  out.push('> **Advisory only.** This review never approves, merges or changes code. Human review, QA and branch protection remain in control. Findings may be wrong or incomplete.');
  out.push('');
  out.push('| | |', '|---|---|');
  out.push(`| Commit reviewed | ${inlineCode(s.run.headSha)} |`);
  out.push(`| Review run | ${inlineCode(s.run.reviewRunId)} |`);
  out.push(`| Files analysed | ${s.coverage.filesIncluded} of ${s.coverage.filesSeen} changed (${s.coverage.filesExcludedByPolicy} excluded by policy, ${s.coverage.filesSkippedGap} not analysed) |`);
  out.push(`| Coverage | ${s.coverage.status}${s.listTruncated ? ' (GitHub file list truncated)' : ''} |`);
  out.push(`| Runtime | ${(s.durationMs / 1000).toFixed(1)} s |`);
  if (s.logsUrl) out.push(`| Workflow logs | ${escapeMarkdown(s.logsUrl, 300)} |`);
  out.push('');

  out.push('### Deterministic checks');
  if (s.tools.length === 0) {
    out.push('_No check results were provided to this review._');
  } else {
    out.push('| Check | Status | Findings |', '|---|---|---|');
    for (const t of s.tools) out.push(`| ${oneLine(t.name, 60)} | ${t.status}${t.errorCode ? ` (${oneLine(t.errorCode, 40)})` : ''} | ${t.findingCount} |`);
    if (s.tools.some((t) => t.status === 'failed' || t.status === 'unavailable')) {
      out.push('', '**A check failed or could not be verified. This is not a clean result.**');
    }
  }
  out.push('');

  out.push('### AI review');
  out.push(aiLine(s.ai));
  out.push('');

  out.push('### Findings by severity');
  out.push('| Critical | High | Medium | Low | Info |', '|---|---|---|---|---|');
  out.push(`| ${SEVERITIES.map((sev) => counts[sev]).join(' | ')} |`);
  if (s.policy.suppressed.length > 0) out.push('', `${s.policy.suppressed.length} AI finding(s) were below the confidence threshold and not published.`);
  if (s.mergedDuplicates > 0) out.push('', `${s.mergedDuplicates} duplicate finding(s) were merged.`);
  out.push('');

  if (s.policy.inline.length > 0) {
    out.push(`### Inline comments posted (${s.policy.inline.length})`);
    for (const f of s.policy.inline) out.push(findingLine(f));
    out.push('');
  }
  if (summaryFindings.length > 0) {
    out.push('### Other findings');
    for (const x of summaryFindings.slice(0, 40)) out.push(findingLine(x.finding, REASON_NOTE[x.reason]));
    if (summaryFindings.length > 40) out.push(`- …and ${summaryFindings.length - 40} more not shown`);
    out.push('');
  }
  if (s.overall === 'idle') out.push('**Nothing was analysed:** this change had no reviewable files (deleted, excluded or sensitive files only), or AI review is off and no deterministic check results were provided. This is not a pass. See docs/configuration.md to enable AI review or feed check results.', '');
  if (all.length === 0 && s.overall === 'complete') out.push('No findings were reported for the analysed changes. This does not guarantee the code is free of defects.', '');

  const gaps = s.skipped;
  if (gaps.length > 0) {
    out.push('### Not analysed (excluded by policy or skipped)');
    const byReason = new Map();
    for (const g of gaps) byReason.set(g.reason, [...(byReason.get(g.reason) ?? []), g.path]);
    out.push('| Reason | Files |', '|---|---|');
    for (const [reason, paths] of byReason) {
      const shown = paths.slice(0, 5).map((p) => inlineCode(p, 80)).join(', ');
      out.push(`| ${SKIP_LABEL[reason] ?? escapeMarkdown(reason, 40)} | ${paths.length}${paths.length > 0 ? ` — ${shown}${paths.length > 5 ? ', …' : ''}` : ''} |`);
    }
    out.push('', 'These files were **not** reviewed by the AI and are not represented as reviewed. Policy exclusions (lockfiles, dependencies, sensitive paths) do not reduce coverage; any other reason does.', '');
  }

  const text = out.join('\n');
  return text.length > MAX_SUMMARY_CHARS ? `${text.slice(0, MAX_SUMMARY_CHARS)}\n\n_…summary truncated_` : text;
}

function aiLine(ai) {
  const model = ai.provider ? `${escapeMarkdown(ai.provider, 40)}/${escapeMarkdown(ai.model ?? 'unknown', 60)}` : null;
  switch (ai.status) {
    case 'disabled':
      return 'AI review is **disabled** for this repository. Only deterministic checks were used.';
    case 'skipped':
      return 'AI review was skipped: there were no reviewable files.';
    case 'unavailable':
      return `**AI review unavailable** (${escapeMarkdown(ai.errorCode ?? 'unknown', 40)}). Existing CI checks are unaffected. This is not a clean result.`;
    case 'failed':
      return `**AI review failed validation** (${escapeMarkdown(ai.errorCode ?? 'unknown', 40)}); its output was discarded. This is not a clean result.`;
    default: {
      const tokens = ai.usage.inputTokens === null ? 'token usage not reported' : `${ai.usage.inputTokens} in / ${ai.usage.outputTokens ?? '?'} out tokens`;
      const rejected = ai.rejected.length > 0 ? `; ${ai.rejected.length} finding(s) rejected by validation` : '';
      return `Model ${model} · prompt ${escapeMarkdown(ai.promptVersion ?? '', 40)} · ${tokens} · estimated cost: not available${rejected}.`;
    }
  }
}

/**
 * Body of an inline review comment.
 *
 * @param {Readonly<import('../findings/model.js').ReviewFinding>} f
 * @returns {string}
 */
export function renderInlineComment(f) {
  const rel = (f.relatedSources ?? []).map((r) => `${oneLine(r.sourceName, 40)}${r.ruleId ? `:${oneLine(r.ruleId, 40)}` : ''}`);
  return [
    findingMarker(f),
    `**${SEVERITY_LABEL[f.severity]} · ${oneLine(f.category, 30)}** — ${oneLine(f.title, 160)}`,
    `_Confidence: ${f.confidence} · source: ${oneLine(f.source === 'ai' ? `AI (${f.sourceName})` : f.sourceName, 80)}${f.ruleId ? ` · rule ${oneLine(f.ruleId, 80)}` : ''}_`,
    '',
    escapeMarkdown(f.description, 1200),
    '',
    `**Why it matters:** ${escapeMarkdown(f.impact, 800)}`,
    `**Evidence:** ${escapeMarkdown(f.evidence, 800)}`,
    `**Suggested direction (not applied):** ${escapeMarkdown(f.suggestedFix, 800)}`,
    `**How to verify:** ${escapeMarkdown(f.validationGuidance, 600)}`,
    ...(rel.length > 0 ? ['', `Also reported by: ${rel.join(', ')}`] : []),
    '',
    `<sub>Advisory AI review · finding ${f.id} · reply \`/ai-review feedback ${f.id} valid|fixed|false_positive|duplicate|not_applicable|needs_investigation\`</sub>`,
  ].join('\n');
}

/**
 * Check Run annotations (max 50 per request; advisory so never 'failure').
 *
 * @param {Readonly<import('../findings/model.js').ReviewFinding>[]} findings inline findings
 * @returns {object[]}
 */
export function toAnnotations(findings) {
  return findings
    .filter((f) => f.filePath !== undefined && f.startLine !== undefined)
    .slice(0, 50)
    .map((f) => ({
      path: f.filePath,
      start_line: f.startLine,
      end_line: f.endLine ?? f.startLine,
      annotation_level: f.severity === 'critical' || f.severity === 'high' ? 'warning' : 'notice',
      title: `[${SEVERITY_LABEL[f.severity]}] ${oneLine(f.title, 120)}`.slice(0, 255),
      message: escapeMarkdown(f.description, 900),
    }));
}
