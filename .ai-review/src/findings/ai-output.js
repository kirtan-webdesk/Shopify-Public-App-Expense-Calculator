/**
 * Strict parsing and validation of the AI provider's response.
 *
 * Nothing the model returns is trusted: the envelope and every finding are
 * schema-validated (unknown keys rejected), locations must fall inside the diff
 * that was actually sent, and the evidence must quote code that really appears
 * near the reported lines. Anything else is rejected, never published as a
 * confirmed issue (SOW 4.2, module 4).
 */
import { z } from 'zod';
import { CATEGORIES, CONFIDENCES, SEVERITIES, createFinding } from './model.js';
import { normalizePath } from '../sanitize/path-policy.js';

export const MAX_FINDINGS_PER_RESPONSE = 25;
const MAX_RESPONSE_CHARS = 200_000;
const MAX_RANGE_LINES = 200;
const EVIDENCE_WINDOW = 5;

const text = (max) => z.string().trim().min(1).max(max);
const lineNo = z.number().int().min(1).max(10_000_000);

export const AiFindingSchema = z.strictObject({
  title: text(160),
  category: z.enum(CATEGORIES),
  severity: z.enum(SEVERITIES),
  confidence: z.enum(CONFIDENCES),
  file_path: text(500),
  start_line: lineNo,
  end_line: lineNo.optional(),
  description: text(2000),
  impact: text(1500),
  evidence: text(2000),
  suggested_fix: text(2000),
  validation_guidance: text(1500),
});

const EnvelopeSchema = z.strictObject({ findings: z.array(z.unknown()).max(MAX_FINDINGS_PER_RESPONSE) });

/**
 * Parse the raw model text into an array of unvalidated finding objects.
 * Accepts bare JSON or a single fenced JSON block; anything else is rejected.
 *
 * @param {string} raw
 * @returns {{ok: true, items: unknown[]} | {ok: false, code: 'empty_response'|'response_too_large'|'malformed_json'|'invalid_envelope'}}
 */
export function parseAiResponse(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return { ok: false, code: 'empty_response' };
  if (raw.length > MAX_RESPONSE_CHARS) return { ok: false, code: 'response_too_large' };

  let body = raw.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(body);
  if (fenced) body = fenced[1].trim();

  let json;
  try {
    json = JSON.parse(body);
  } catch {
    return { ok: false, code: 'malformed_json' };
  }
  const envelope = EnvelopeSchema.safeParse(json);
  if (!envelope.success) return { ok: false, code: 'invalid_envelope' };
  return { ok: true, items: envelope.data.findings };
}

function squash(s) {
  return s.replace(/\s+/g, ' ').trim();
}

/** Backtick-quoted code spans of a reasonable length found in the evidence. */
function quotedSpans(evidence) {
  const spans = [];
  for (const m of evidence.matchAll(/`([^`\n]{4,300})`/g)) spans.push(squash(m[1]));
  return spans;
}

/**
 * Validate AI findings against the sanitized diff that was sent to the model.
 *
 * @param {unknown[]} items
 * @param {import('../sanitize/sanitizer.js').SanitizedFile[]} files
 * @param {{headSha: string, reviewRunId?: string, sourceName: string}} context
 * @returns {{accepted: Readonly<import('./model.js').ReviewFinding>[], rejected: {index: number, reason: string}[]}}
 */
export function validateAiFindings(items, files, context) {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const accepted = [];
  const rejected = [];

  items.forEach((item, index) => {
    const parsed = AiFindingSchema.safeParse(item);
    if (!parsed.success) {
      rejected.push({ index, reason: 'schema_invalid' });
      return;
    }
    const f = parsed.data;
    const path = normalizePath(f.file_path);
    const file = path === null ? undefined : byPath.get(path);
    if (!file) {
      rejected.push({ index, reason: 'file_not_in_diff' });
      return;
    }

    const start = f.start_line;
    const end = f.end_line ?? f.start_line;
    if (end < start) {
      rejected.push({ index, reason: 'invalid_range' });
      return;
    }
    if (end - start >= MAX_RANGE_LINES) {
      rejected.push({ index, reason: 'range_too_large' });
      return;
    }
    for (let n = start; n <= end; n += 1) {
      if (!file.visibleLines.has(n)) {
        rejected.push({ index, reason: n === start ? 'line_not_in_diff' : 'range_not_in_diff' });
        return;
      }
    }

    const spans = quotedSpans(f.evidence);
    if (spans.length === 0) {
      rejected.push({ index, reason: 'evidence_not_quoted' });
      return;
    }
    const windowText = [];
    for (let n = start - EVIDENCE_WINDOW; n <= end + EVIDENCE_WINDOW; n += 1) {
      const t = file.lineText.get(n);
      if (t !== undefined) windowText.push(squash(t));
    }
    const haystack = windowText.join(' ');
    if (!spans.some((s) => haystack.includes(s))) {
      rejected.push({ index, reason: 'ungrounded_evidence' });
      return;
    }

    let touchesChanged = false;
    for (let n = start; n <= end; n += 1) if (file.addedLines.has(n)) touchesChanged = true;

    accepted.push(
      createFinding({
        source: 'ai',
        sourceName: context.sourceName,
        category: f.category,
        severity: f.severity,
        confidence: f.confidence,
        filePath: file.path,
        startLine: start,
        ...(f.end_line !== undefined && f.end_line !== f.start_line ? { endLine: f.end_line } : {}),
        title: f.title,
        description: f.description,
        impact: f.impact,
        evidence: f.evidence,
        suggestedFix: f.suggested_fix,
        validationGuidance: f.validation_guidance,
        headSha: context.headSha,
        reviewRunId: context.reviewRunId,
        touchesChangedLines: touchesChanged,
      }),
    );
  });

  return { accepted, rejected };
}
