/**
 * Secret detection and redaction.
 *
 * Detection is pattern based and intentionally conservative about *where* it
 * redacts: only the matched span is replaced. It never returns the secret value,
 * only the rule id and position, so callers can log safe events.
 *
 * Limitation (documented in docs/security.md): pattern matching cannot find
 * every secret (for example high-entropy values with no recognisable shape).
 * It reduces risk; it is not a guarantee. Path exclusions and the approved
 * provider terms remain the primary controls.
 */

/**
 * @typedef {object} SecretRule
 * @property {string} id
 * @property {RegExp} re must use the g flag (and d flag when valueGroup is set)
 * @property {number} [valueGroup] capture group to redact instead of the whole match
 * @property {boolean} [wholeFile] true when one hit means the file must not be sent at all
 */

/** @type {SecretRule[]} */
const RULES = [
  { id: 'private_key', re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g, wholeFile: true },
  { id: 'aws_access_key_id', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: 'github_token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{50,255})\b/g },
  { id: 'slack_token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { id: 'stripe_secret', re: /\b[sr]k_live_[0-9A-Za-z]{16,}\b/g },
  { id: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: 'groq_key', re: /\bgsk_[A-Za-z0-9]{20,}\b/g },
  { id: 'anthropic_key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'openai_key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b/g },
  { id: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { id: 'credentials_in_url', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s:@/]{3,}@[^\s/]+/gi },
  {
    id: 'secret_assignment',
    re: /[\w.-]*(?:api[_-]?key|secret|token|passw(?:or)?d|private[_-]?key|access[_-]?key)[\w.-]*\s*[:=]\s*(['"`])([^'"`\s]{12,})\1/gid,
    valueGroup: 2,
  },
];

/**
 * @typedef {object} SecretHit
 * @property {string} rule rule id
 * @property {number} start inclusive character offset of the span to redact
 * @property {number} end exclusive character offset
 * @property {boolean} wholeFile
 */

/**
 * Find likely secrets in a piece of text. Never returns secret values.
 *
 * @param {string} text typically a single line
 * @returns {SecretHit[]} hits sorted by start offset, non-overlapping
 */
export function findSecrets(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  /** @type {SecretHit[]} */
  const hits = [];
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    for (const m of text.matchAll(rule.re)) {
      let start = m.index;
      let end = m.index + m[0].length;
      if (rule.valueGroup !== undefined && m.indices?.[rule.valueGroup]) {
        [start, end] = m.indices[rule.valueGroup];
      }
      hits.push({ rule: rule.id, start, end, wholeFile: rule.wholeFile === true });
    }
  }
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const h of hits) {
    const last = merged[merged.length - 1];
    if (last && h.start < last.end) {
      if (h.wholeFile) last.wholeFile = true;
      last.end = Math.max(last.end, h.end);
      continue;
    }
    merged.push({ ...h });
  }
  return merged;
}

/**
 * Replace detected secrets with `[REDACTED:<rule>]`.
 *
 * @param {string} text
 * @returns {{text: string, hits: SecretHit[]}}
 */
export function redactSecrets(text) {
  const hits = findSecrets(text);
  if (hits.length === 0) return { text, hits };
  let out = '';
  let cursor = 0;
  for (const h of hits) {
    out += text.slice(cursor, h.start) + `[REDACTED:${h.rule}]`;
    cursor = h.end;
  }
  out += text.slice(cursor);
  return { text: out, hits };
}
