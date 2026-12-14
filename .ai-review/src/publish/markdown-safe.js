/**
 * Markdown safety for untrusted text (AI output, scanner messages, file paths).
 *
 * The bot posts under a trusted identity, so anything derived from repository
 * content must not be able to ping people, inject HTML/images/links, or break
 * out of the formatting we put around it.
 */

/** Zero-width space used to defuse @mentions and #refs. */
const ZWSP = '​';

/**
 * Escape untrusted text for use inside normal markdown paragraphs/tables.
 *
 * @param {unknown} value
 * @param {number} [max] maximum output length
 * @returns {string}
 */
export function escapeMarkdown(value, max = 500) {
  let s = String(value ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
  if (s.length > max) s = `${s.slice(0, max - 1)}…`;
  // Single-line backtick code spans are kept verbatim: GitHub shows their content
  // literally (no HTML, links or mentions are interpreted inside them), so
  // escaping would only corrupt the quoted code.
  return s
    .split(/(`[^`\n]+`)/g)
    .map((part, i) => (i % 2 === 1 ? part : escapePlain(part)))
    .join('');
}

function escapePlain(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/(^|[^\w`])@(?=[A-Za-z0-9_-])/g, `$1@${ZWSP}`)
    .replace(/(^|[^\w`&])#(?=\d)/g, `$1#${ZWSP}`)
    .replace(/!\[/g, '!\\[')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/\|/g, '\\|')
    .replace(/```/g, "'''");
}

/**
 * Render untrusted text as an inline code span (safe for paths and identifiers).
 *
 * @param {unknown} value
 * @param {number} [max]
 * @returns {string}
 */
export function inlineCode(value, max = 200) {
  const s = String(value ?? '').replace(/[\r\n`]+/g, ' ').slice(0, max);
  return `\`${s}\``;
}

/**
 * Collapse to a single line (for table cells and titles).
 *
 * @param {unknown} value
 * @param {number} [max]
 * @returns {string}
 */
export function oneLine(value, max = 160) {
  return escapeMarkdown(String(value ?? '').replace(/\s+/g, ' '), max);
}
