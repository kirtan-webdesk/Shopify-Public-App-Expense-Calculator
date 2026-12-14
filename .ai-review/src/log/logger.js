/**
 * Structured logger that is safe by construction.
 *
 * - Fields whose names look like credentials or source content are never written.
 * - String values are secret-redacted and truncated, so a raw diff cannot be
 *   dumped by accident.
 * - Output is one JSON object per line to an injectable sink (stderr by default).
 */
import { redactSecrets } from '../sanitize/secret-detector.js';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_STRING = 300;
const MAX_DEPTH = 4;
const BLOCKED_KEY = /(token|secret|password|passwd|authorization|api[_-]?key|credential|cookie)/i;
const CONTENT_KEY = /^(diff|patch|content|source|code|text|body|prompt|response|raw|hunks|lines)$/i;

function safeValue(value, depth) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const redacted = redactSecrets(value).text;
    return redacted.length > MAX_STRING ? `${redacted.slice(0, MAX_STRING)}…[truncated ${redacted.length - MAX_STRING}]` : redacted;
  }
  if (value instanceof Error) return { name: value.name, message: safeValue(value.message, depth + 1), code: value.code };
  if (depth >= MAX_DEPTH) return '[max-depth]';
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => safeValue(v, depth + 1));
  if (typeof value === 'object') return safeFields(value, depth + 1);
  return `[${typeof value}]`;
}

function safeFields(fields, depth = 0) {
  const out = {};
  for (const [key, value] of Object.entries(fields)) {
    // Numbers and booleans cannot carry a credential (e.g. maxOutputTokens), so they stay readable.
    if (BLOCKED_KEY.test(key) && typeof value !== 'number' && typeof value !== 'boolean') out[key] = '[REDACTED]';
    else if (CONTENT_KEY.test(key) && typeof value !== 'number' && typeof value !== 'boolean') out[key] = '[OMITTED]';
    else out[key] = safeValue(value, depth);
  }
  return out;
}

/**
 * @typedef {object} Logger
 * @property {(msg: string, fields?: object) => void} debug
 * @property {(msg: string, fields?: object) => void} info
 * @property {(msg: string, fields?: object) => void} warn
 * @property {(msg: string, fields?: object) => void} error
 * @property {(bindings: object) => Logger} child
 */

/**
 * Create a logger.
 *
 * @param {{level?: keyof typeof LEVELS, sink?: (line: string) => void, bindings?: object, now?: () => Date}} [options]
 * @returns {Logger}
 */
export function createLogger({ level = 'info', sink = (line) => process.stderr.write(`${line}\n`), bindings = {}, now = () => new Date() } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const base = safeFields(bindings);

  function write(lvl, msg, fields = {}) {
    if (LEVELS[lvl] < threshold) return;
    const record = { time: now().toISOString(), level: lvl, msg: safeValue(String(msg), 0), ...base, ...safeFields(fields) };
    sink(JSON.stringify(record));
  }

  return {
    debug: (msg, fields) => write('debug', msg, fields),
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields),
    child: (more) => createLogger({ level, sink, now, bindings: { ...bindings, ...more } }),
  };
}
