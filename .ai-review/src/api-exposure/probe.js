/**
 * Live "is this endpoint reachable without logging in?" probe.
 *
 * Safety rules enforced here, not left to the caller:
 *   - Only GET is ever sent. Routes that change state are never called.
 *   - The target origin must be listed in an explicit allowlist (PROBE_ALLOWED_ORIGINS),
 *     must be https (http only for loopback), and may not be a non-loopback IP address
 *     (this keeps the probe away from internal networks and cloud metadata endpoints).
 *   - No cookies, no Authorization header: the request is exactly what an anonymous
 *     visitor's browser would send.
 *   - Redirects are never followed off-origin.
 *   - Bounded: request cap, per-request timeout, delay between requests, body size cap.
 *   - Response bodies are never stored or reported. Only status, content type, size,
 *     the JSON *shape* (key names and record counts) are kept, so a probe cannot leak
 *     the personal data it may discover.
 */
import { createHash, randomBytes } from 'node:crypto';

export class ProbeConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProbeConfigError';
  }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const SENSITIVE_KEY = /(e-?mail|phone|mobile|password|passwd|secret|token|api[-_]?key|address|ssn|dob|birth|card|iban|salary|first[-_]?name|last[-_]?name|full[-_]?name|ip[-_]?address)/i;
const LOGIN_PATH = /(log-?in|sign-?in|sso|oauth|authorize|auth\/)/i;
const MAX_BODY_BYTES = 64 * 1024;
const USER_AGENT = 'webdesk-api-exposure-probe/1 (read-only; owner-authorised)';

/**
 * Validate the probe target and return it as a URL (the caller trims the path's trailing slash).
 * @param {string} baseUrl
 * @param {string[]} allowedOrigins
 * @returns {URL}
 */
export function validateTarget(baseUrl, allowedOrigins) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new ProbeConfigError('base URL is not a valid URL');
  }
  if (url.username || url.password) throw new ProbeConfigError('base URL must not contain credentials');
  if (url.search || url.hash) throw new ProbeConfigError('base URL must not contain a query string or fragment');
  const loopback = LOOPBACK.has(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new ProbeConfigError('base URL must be https (http is only allowed for localhost)');
  }
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(url.hostname) || url.hostname.startsWith('[');
  if (isIp && !loopback) throw new ProbeConfigError('IP-address targets are refused (use a domain name you own, or localhost)');
  const allowed = (allowedOrigins ?? []).map((o) => {
    try {
      return new URL(o).origin;
    } catch {
      return null;
    }
  });
  if (!allowed.includes(url.origin)) {
    throw new ProbeConfigError(`origin ${url.origin} is not listed in PROBE_ALLOWED_ORIGINS; add it only if you own or are authorised to test it`);
  }
  return url;
}

/** Fill :params from supplied values; null when a value is missing or the route is a wildcard. */
export function buildProbePath(routePath, params = {}) {
  if (routePath.includes('*')) return null;
  let missing = false;
  const filled = routePath.replace(/:([A-Za-z0-9_]+)(\?)?/g, (_m, name, optional) => {
    if (Object.hasOwn(params, name)) return encodeURIComponent(params[name]);
    if (optional) return '';
    missing = true;
    return '';
  });
  if (missing) return null;
  return filled.replace(/\/{2,}/g, '/') || '/';
}

function hasData(value) {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.values(value).some(hasData);
  if (typeof value === 'string') return value.length > 0;
  return true;
}

/** Describe a JSON value by shape only. Values are never copied out. */
export function describeJson(value) {
  const keys = new Set();
  const collect = (v, depth) => {
    if (depth > 2 || v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      if (v.length > 0) collect(v[0], depth + 1);
      return;
    }
    for (const [k, child] of Object.entries(v)) {
      if (keys.size < 40) keys.add(k.replace(/[^\w.-]/g, '').slice(0, 40));
      collect(child, depth + 1);
    }
  };
  collect(value, 0);
  let records = null;
  if (Array.isArray(value)) records = value.length;
  else if (value && typeof value === 'object') {
    const arrays = Object.values(value).filter(Array.isArray);
    if (arrays.length === 1) records = arrays[0].length;
  }
  const keyList = [...keys];
  return {
    type: Array.isArray(value) ? 'array' : typeof value,
    records,
    keys: keyList.slice(0, 15),
    sensitiveFieldNames: keyList.filter((k) => SENSITIVE_KEY.test(k)).slice(0, 15),
    hasData: hasData(value),
  };
}

async function readCapped(res) {
  const reader = res.body?.getReader?.();
  if (!reader) {
    const text = await res.text();
    return { text: text.slice(0, MAX_BODY_BYTES), bytes: text.length, truncated: text.length > MAX_BODY_BYTES };
  }
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_BODY_BYTES) {
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }
  return { text: Buffer.concat(chunks).toString('utf8'), bytes, truncated };
}

/** Short fingerprint of an HTML page's visible text. Only the hash is kept, never the text. */
function visibleTextHash(html) {
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

function contentClass(contentType) {
  const ct = String(contentType ?? '').toLowerCase();
  if (ct.includes('json')) return 'json';
  if (ct.includes('html')) return 'html';
  if (ct.startsWith('text/')) return 'text';
  return ct ? 'other' : 'none';
}

/**
 * Send one anonymous GET and classify the answer.
 * @returns {Promise<object>}
 */
export async function probeOne(url, { fetchImpl = fetch, timeoutMs = 8000, maxRedirects = 2 } = {}) {
  let current = url;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(current, {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        headers: { accept: 'application/json, text/html;q=0.8, */*;q=0.5', 'user-agent': USER_AGENT },
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      return { classification: 'unreachable', status: null, note: err?.name === 'AbortError' ? 'timeout' : 'network error' };
    }
    try {
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) return { classification: 'redirect', status: res.status, note: 'redirect without location' };
        const next = new URL(location, current);
        const sameOrigin = next.origin === new URL(current).origin;
        if (LOGIN_PATH.test(next.pathname) || !sameOrigin) {
          return {
            classification: LOGIN_PATH.test(next.pathname) ? 'auth_required' : 'redirect_external',
            status: res.status,
            note: `redirects to ${sameOrigin ? next.pathname : next.origin}`,
          };
        }
        current = next.toString();
        continue;
      }
      const contentType = res.headers.get('content-type') ?? '';
      const cls = contentClass(contentType);
      const base = { status: res.status, contentType: contentType.split(';')[0].trim().slice(0, 60), contentClass: cls };
      if (res.status === 401 || res.status === 403) return { ...base, classification: 'auth_required', bytes: 0 };
      if (res.status === 404) return { ...base, classification: 'not_found', bytes: 0 };
      if (res.status === 410) return { ...base, classification: 'gone', bytes: 0, note: '410 Gone (often a session-token bounce, not data)' };
      if (res.status === 405) return { ...base, classification: 'method_not_allowed', bytes: 0 };
      if (res.status >= 500) return { ...base, classification: 'server_error', bytes: 0 };
      if (res.status >= 400) return { ...base, classification: 'client_error', bytes: 0 };
      const body = await readCapped(res);
      const out = { ...base, bytes: body.bytes, truncated: body.truncated };
      if (cls === 'json') {
        try {
          const json = describeJson(JSON.parse(body.text));
          return { ...out, classification: json.hasData ? 'exposed_data' : 'public_empty', json };
        } catch {
          return { ...out, classification: 'public_response', note: 'invalid or truncated JSON' };
        }
      }
      if (cls === 'html') return { ...out, classification: 'public_response', textHash: visibleTextHash(body.text) };
      return { ...out, classification: 'public_response' };
    } finally {
      clearTimeout(timer);
    }
  }
  return { classification: 'redirect', status: null, note: 'too many redirects' };
}

/**
 * Probe GET-able routes of a deployed site.
 *
 * @param {object} args
 * @param {string} args.baseUrl
 * @param {string[]} args.allowedOrigins
 * @param {object[]} args.routes routes from scanRoutes()
 * @param {Record<string,string>} [args.params] values for :params (never guessed)
 * @param {boolean} [args.includePages] also probe routes that render pages
 */
export async function probeRoutes({
  baseUrl,
  allowedOrigins,
  routes,
  params = {},
  includePages = false,
  delayMs = 250,
  timeoutMs = 8000,
  maxRequests = 100,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const base = validateTarget(baseUrl, allowedOrigins);
  const prefix = base.pathname.replace(/\/+$/, '');
  const results = [];
  let sent = 0;
  const request = async (path) => {
    if (sent > 0 && delayMs > 0) await sleep(delayMs);
    sent += 1;
    return probeOne(`${base.origin}${prefix}${path}`, { fetchImpl, timeoutMs });
  };

  // Catch-all baseline: a path that cannot exist. If it answers 200, "200" proves nothing.
  const baselinePath = `/__exposure_probe_${randomBytes(4).toString('hex')}`;
  const baseline = await request(baselinePath);
  const catchAll = baseline.status !== null && baseline.status >= 200 && baseline.status < 300;

  const seen = new Set();
  for (const route of routes) {
    const getable = route.method === 'GET' || route.method === 'ANY';
    if (!getable) {
      results.push({ routeId: route.id, path: route.path, classification: 'not_probed', note: 'only GET is ever sent; state-changing routes are not called' });
      continue;
    }
    if (route.kind === 'page' && !includePages) {
      results.push({ routeId: route.id, path: route.path, classification: 'not_probed', note: 'page route (use includePages to probe)' });
      continue;
    }
    const path = buildProbePath(route.path, params);
    if (path === null) {
      results.push({ routeId: route.id, path: route.path, classification: 'skipped_needs_param', note: 'route has a parameter or wildcard; supply a value you are allowed to use' });
      continue;
    }
    if (seen.has(path)) {
      results.push({ routeId: route.id, path: route.path, classification: 'duplicate', note: 'same URL already probed' });
      continue;
    }
    if (sent >= maxRequests) {
      results.push({ routeId: route.id, path: route.path, classification: 'not_probed', note: 'request cap reached' });
      continue;
    }
    seen.add(path);
    const r = await request(path);
    const sameAsBaseline = catchAll && r.status === baseline.status && r.contentClass === baseline.contentClass && Math.abs((r.bytes ?? 0) - (baseline.bytes ?? 0)) <= Math.max(64, (baseline.bytes ?? 0) * 0.02);
    results.push({
      routeId: route.id,
      path: route.path,
      probedPath: path,
      ...r,
      ...(sameAsBaseline ? { classification: 'catch_all', note: 'same answer as a path that cannot exist; not evidence of an endpoint' } : {}),
    });
  }
  // Several different routes returning the same visible page is a shared login/error/landing
  // shell, not data. Group by fingerprint and relabel (a lone match stays a normal response).
  const byHash = new Map();
  for (const r of results) {
    if (r.textHash && r.classification === 'public_response') byHash.set(r.textHash, [...(byHash.get(r.textHash) ?? []), r]);
  }
  for (const group of byHash.values()) {
    if (new Set(group.map((r) => r.probedPath)).size < 2) continue;
    for (const r of group) {
      r.classification = 'shared_shell';
      r.note = `same visible page as ${group.length - 1} other route(s): likely a login, error or landing page, not data`;
    }
  }
  return {
    target: base.origin,
    requestsSent: sent,
    baseline: { status: baseline.status, catchAll },
    results,
  };
}
