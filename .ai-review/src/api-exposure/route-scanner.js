/**
 * Static API route scanner.
 *
 * Finds HTTP routes in source files and reports whether any authentication
 * check is visible near them. This is a heuristic read of the code: "auth found"
 * means auth-looking code is present, not that it is correct, and "no auth
 * found" means a human (or the live probe) must confirm. Nothing is executed
 * and no source text leaves this module except short, redacted evidence lines.
 *
 * Supported route styles (platform-neutral):
 *   - Express/Fastify/Koa-router style  app.get('/x', ...), router.post('/y', ...)
 *   - File-based "routes" folders (Remix / React Router): loader = GET, action = writes
 *   - File-based app router (route.ts exporting GET/POST/...)
 *   - File-based pages/api handlers
 */
import { createHash } from 'node:crypto';
import { evaluatePath } from '../sanitize/path-policy.js';
import { redactSecrets } from '../sanitize/secret-detector.js';

export const SOURCE_EXTENSIONS = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'];
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE', 'ACTION']);

/** Generic auth-looking identifiers. Extra patterns can be supplied per project. */
const DEFAULT_AUTH_PATTERN = new RegExp(
  '\\b(?:authenticate\\w*|authorize\\w*|authorise\\w*|requireAuth\\w*|requireUser|requireSession|requireLogin|requireAdmin|' +
    'ensureAuth\\w*|ensureLoggedIn|isAuthenticated|isLoggedIn|verifyToken|verifyJwt|jwtVerify|jwt\\.verify|' +
    'passport\\.authenticate|getServerSession|getSession|validateSession|checkAuth\\w*|checkPermission\\w*|' +
    'withAuth\\w*|currentUser|verifyHmac|verifySignature|is\\w*Authori[sz]ed\\w*|verifyBearer\\w*|verifyCron\\w*|cronAuth\\w*|timingSafeEqual)\\s*[.(]|\\bauth\\s*\\(|["\']authorization["\']',
  'i',
);

/** Same names, but also when passed by reference as middleware: app.get('/x', requireAuth, handler). */
const AUTH_IDENT = /\b(?:authenticate\w*|authorize\w*|authorise\w*|requireAuth\w*|requireUser|requireSession|requireLogin|requireAdmin|ensureAuth\w*|ensureLoggedIn|isAuthenticated|isLoggedIn|verifyToken|verifyJwt|jwtCheck|checkAuth\w*|checkPermission\w*|withAuth\w*|passport)\b/i;

/** Paths that are normally public on purpose. Reported as "intended public", not as a problem. */
export const DEFAULT_PUBLIC_PATHS = Object.freeze([
  '/health', '/healthz', '/ready', '/readyz', '/live', '/livez', '/ping', '/status', '/robots.txt', '/favicon.ico', '/sitemap.xml',
]);

const SENSITIVE_WORDS = new Set([
  'user', 'users', 'account', 'accounts', 'customer', 'customers', 'client', 'clients', 'order', 'orders', 'payment', 'payments',
  'invoice', 'invoices', 'admin', 'token', 'tokens', 'secret', 'secrets', 'profile', 'profiles', 'me', 'member', 'members',
  'staff', 'employee', 'employees', 'billing', 'subscription', 'subscriptions', 'session', 'sessions', 'settings', 'key', 'keys',
  'export', 'exports', 'report', 'reports',
]);

const SKIP_DIR_NAMES = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.nuxt', '.output', 'vendor', '.ai-review', '.cache', '.turbo']);
export function shouldWalkDir(name) {
  return !SKIP_DIR_NAMES.has(name);
}

/** Remove comments so "// TODO authenticate" does not count as auth. Line count is preserved. */
export function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .split('\n')
    .map((line) => (/^\s*\/\//.test(line) ? '' : line.replace(/(^|\s)\/\/\s.*$/, '$1')))
    .join('\n');
}

function lineOf(text, index) {
  let n = 1;
  for (let i = 0; i < index; i += 1) if (text.charCodeAt(i) === 10) n += 1;
  return n;
}

function routeId(method, path, file) {
  return `r_${createHash('sha1').update(`${method} ${path} ${file}`).digest('hex').slice(0, 10)}`;
}

function globMatch(glob, path) {
  const re = new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
  return re.test(path);
}

function isTestFile(file) {
  return /(^|\/)(__tests__|__mocks__|tests?|spec|e2e|cypress)\//i.test(file) || /\.(test|spec)\.[cm]?[jt]sx?$/i.test(file);
}

/* ---------- path derivation ---------- */

/** Flat/nested "routes" folder naming: api.users.$id.tsx -> /api/users/:id */
export function remixPath(relInsideRoutes) {
  let p = relInsideRoutes.replace(/\.[cm]?[jt]sx?$/, '');
  p = p.replace(/\/(route|index)$/, '').replace(/(^|\/)_index$/, '$1');
  const segments = [];
  for (const slash of p.split('/')) {
    // split on dots, but keep "[.]" as a literal dot
    const parts = slash.replace(/\[\.\]/g, '\u0001').split('.').map((s) => s.replace(/\u0001/g, '.'));
    for (const part of parts) {
      if (part === '' || part === '_index' || part === 'route') continue;
      if (part.startsWith('_') && !part.startsWith('__')) continue; // pathless layout
      if (part === '$') segments.push('*');
      else if (part.startsWith('($') && part.endsWith(')')) segments.push(`:${part.slice(2, -1)}?`);
      else if (part.startsWith('$')) segments.push(`:${part.slice(1)}`);
      else segments.push(part.replace(/^\(|\)$/g, ''));
    }
  }
  return `/${segments.join('/')}`;
}

function nextAppPath(relInsideApp) {
  const p = relInsideApp.replace(/\/?route\.[cm]?[jt]sx?$/, '');
  const segments = p
    .split('/')
    .filter((s) => s && !/^\(.*\)$/.test(s) && !s.startsWith('@'))
    .map((s) => (s.startsWith('[...') ? '*' : s.startsWith('[') ? `:${s.slice(1, -1)}` : s));
  return `/${segments.join('/')}`;
}

function nextPagesPath(relInsidePages) {
  const p = relInsidePages.replace(/\.[cm]?[jt]sx?$/, '').replace(/(^|\/)index$/, '');
  const segments = p
    .split('/')
    .filter(Boolean)
    .map((s) => (s.startsWith('[...') ? '*' : s.startsWith('[') ? `:${s.slice(1, -1)}` : s));
  return `/${segments.join('/')}`;
}

/* ---------- auth + risk helpers ---------- */

/** An import such as `from './authorize.js'` names a module, it is not an auth check. */
function isImportLine(line) {
  return /^\s*import\b/.test(line) || /\bfrom\s+['"]/.test(line) || /\brequire\s*\(\s*['"]/.test(line);
}

function authEvidenceFor(lines, authPattern, fromLine = 0, toLine = lines.length) {
  for (let i = fromLine; i < toLine; i += 1) {
    if (!isImportLine(lines[i]) && authPattern.test(lines[i])) return { line: i + 1, text: redactSecrets(lines[i].trim()).text.slice(0, 140) };
  }
  return null;
}

function hasSensitiveHint(path) {
  return path
    .split('/')
    .some((seg) => SENSITIVE_WORDS.has(seg.replace(/^:/, '').replace(/\?$/, '').toLowerCase()));
}

function riskFor({ authFound, method, sensitive, intendedPublic }) {
  if (authFound) return 'none';
  if (intendedPublic) return 'info';
  if (WRITE_METHODS.has(method) || sensitive) return 'high';
  return 'medium';
}

function buildRoute(base, ctx) {
  const { method, path, file, line, kind, framework, pathCertainty, auth } = base;
  const intendedPublic = ctx.publicPaths.some((g) => globMatch(g, path));
  const sensitive = hasSensitiveHint(path);
  const authFound = auth.status === 'auth_found';
  return {
    id: routeId(method, path, file),
    method,
    path,
    file,
    line,
    kind,
    framework,
    pathCertainty,
    auth,
    sensitiveHint: sensitive,
    intendedPublic,
    risk: riskFor({ authFound, method, sensitive, intendedPublic }),
  };
}

/* ---------- per-style scanners ---------- */

const EXPRESS_RECEIVER = /^(?:app|router|server|api|fastify|route|routes|r|\w*Router|\w*App|\w*Api)$/;
const EXPRESS_CALL = /\b(\w+)\.(get|post|put|patch|delete|all|head)\s*\(\s*(['"`])(\/[^'"`]*)\3([^\n]*)/g;
const EXPRESS_USE = /\b(\w+)\.use\s*\(([^\n]*)/g;

function scanExpress(file, code, ctx) {
  const out = [];
  const lines = code.split('\n');
  const globalAuth = [];
  for (const m of code.matchAll(EXPRESS_USE)) {
    if (EXPRESS_RECEIVER.test(m[1]) && (ctx.authPattern.test(m[2]) || AUTH_IDENT.test(m[2]))) {
      globalAuth.push({ line: lineOf(code, m.index), text: redactSecrets(lines[lineOf(code, m.index) - 1].trim()).text.slice(0, 140) });
    }
  }
  for (const m of code.matchAll(EXPRESS_CALL)) {
    if (!EXPRESS_RECEIVER.test(m[1])) continue;
    const line = lineOf(code, m.index);
    const method = m[2].toUpperCase() === 'ALL' ? 'ANY' : m[2].toUpperCase();
    let auth = { status: 'no_auth_found', scope: null, evidence: null };
    const onLine = ctx.authPattern.test(m[5]) || AUTH_IDENT.test(m[5]) ? { line, text: redactSecrets(lines[line - 1].trim()).text.slice(0, 140) } : null;
    const before = globalAuth.find((g) => g.line <= line);
    if (onLine) auth = { status: 'auth_found', scope: 'route', evidence: onLine };
    else if (before) auth = { status: 'auth_found', scope: 'global_middleware', evidence: before };
    out.push(buildRoute({
      method, path: m[4], file, line, kind: 'api', framework: 'express-style',
      pathCertainty: m[1] === 'app' || m[1] === 'server' || m[1] === 'fastify' ? 'exact' : 'prefix_unknown', auth,
    }, ctx));
  }
  return out;
}

function fileLevelAuth(code, ctx) {
  const ev = authEvidenceFor(code.split('\n'), ctx.authPattern);
  return ev ? { status: 'auth_found', scope: 'file', evidence: ev } : { status: 'no_auth_found', scope: null, evidence: null };
}

const EXPORT_LOADER = /\bexport\s+(?:async\s+)?(?:function|const|let)\s+loader\b/;
const EXPORT_ACTION = /\bexport\s+(?:async\s+)?(?:function|const|let)\s+action\b/;
const EXPORT_DEFAULT = /\bexport\s+default\b/;

function scanRemix(file, code, ctx) {
  const idx = file.indexOf('/routes/');
  const rel = idx >= 0 ? file.slice(idx + '/routes/'.length) : file.replace(/^routes\//, '');
  const path = remixPath(rel);
  const kind = EXPORT_DEFAULT.test(code) ? 'page' : 'api';
  const auth = fileLevelAuth(code, ctx);
  const out = [];
  const l = code.match(EXPORT_LOADER);
  const a = code.match(EXPORT_ACTION);
  if (l) out.push(buildRoute({ method: 'GET', path, file, line: lineOf(code, l.index), kind, framework: 'file-routes', pathCertainty: 'exact', auth }, ctx));
  if (a) out.push(buildRoute({ method: 'ACTION', path, file, line: lineOf(code, a.index), kind, framework: 'file-routes', pathCertainty: 'exact', auth }, ctx));
  return out;
}

const NEXT_METHOD = /\bexport\s+(?:async\s+)?(?:function\s+|const\s+)(GET|POST|PUT|PATCH|DELETE|HEAD)\b/g;

function scanNextApp(file, code, ctx) {
  const rel = file.replace(/^(?:.*\/)?app\//, '');
  const path = nextAppPath(rel);
  const auth = fileLevelAuth(code, ctx);
  const out = [];
  for (const m of code.matchAll(NEXT_METHOD)) {
    out.push(buildRoute({ method: m[1], path, file, line: lineOf(code, m.index), kind: 'api', framework: 'app-router', pathCertainty: 'exact', auth }, ctx));
  }
  return out;
}

function scanNextPages(file, code, ctx) {
  const rel = file.replace(/^(?:.*\/)?pages\/api\//, '');
  const path = `/api${nextPagesPath(rel) === '/' ? '' : nextPagesPath(rel)}`;
  if (!/\bexport\s+default\b/.test(code) && !/module\.exports/.test(code)) return [];
  const auth = fileLevelAuth(code, ctx);
  return [buildRoute({ method: 'ANY', path, file, line: 1, kind: 'api', framework: 'pages-api', pathCertainty: 'exact', auth }, ctx)];
}

/* ---------- public API ---------- */

/**
 * @param {{path: string, text: string}[]} files repository-relative paths with contents
 * @param {object} [options]
 * @param {string[]} [options.publicPaths] route globs that are public on purpose
 * @param {RegExp[]} [options.extraAuthPatterns] project-specific auth identifiers
 * @returns {{routes: object[], filesScanned: number, filesSkipped: number}}
 */
export function scanRoutes(files, options = {}) {
  const publicPaths = [...DEFAULT_PUBLIC_PATHS, ...(options.publicPaths ?? [])];
  const extra = (options.extraAuthPatterns ?? []).map((re) => re.source);
  const authPattern = extra.length > 0 ? new RegExp(`${DEFAULT_AUTH_PATTERN.source}|${extra.join('|')}`, 'i') : DEFAULT_AUTH_PATTERN;
  const ctx = { publicPaths, authPattern };

  const routes = [];
  let scanned = 0;
  let skipped = 0;
  for (const f of files) {
    const decision = evaluatePath(f.path);
    const ext = f.path.slice(f.path.lastIndexOf('.'));
    if (!decision.allowed || !SOURCE_EXTENSIONS.includes(ext) || isTestFile(decision.path) || typeof f.text !== 'string') {
      skipped += 1;
      continue;
    }
    scanned += 1;
    const file = decision.path;
    const code = stripComments(f.text);
    if (/(^|\/)routes\//.test(file) && (EXPORT_LOADER.test(code) || EXPORT_ACTION.test(code))) {
      routes.push(...scanRemix(file, code, ctx));
    } else if (/(^|\/)pages\/api\//.test(file)) {
      routes.push(...scanNextPages(file, code, ctx));
    } else if (/(^|\/)app\/(?:.*\/)?route\.[cm]?[jt]sx?$/.test(file)) {
      routes.push(...scanNextApp(file, code, ctx));
    }
    routes.push(...scanExpress(file, code, ctx));
  }
  routes.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method) || a.file.localeCompare(b.file));
  return { routes, filesScanned: scanned, filesSkipped: skipped };
}
