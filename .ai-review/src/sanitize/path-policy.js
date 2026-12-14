/**
 * Path policy: decides which changed files may be considered for review.
 *
 * Every excluded file gets a stable reason code so the review output can say
 * exactly why a file was not analysed. Files matching a sensitive pattern are
 * excluded before any content is read.
 */

/** Reason codes for excluded paths. */
export const PATH_REASONS = Object.freeze({
  UNSAFE_PATH: 'unsafe_path',
  SENSITIVE: 'sensitive_path',
  DEPENDENCY: 'dependency_dir',
  BUILD_OUTPUT: 'build_output',
  GENERATED: 'generated_file',
  LOCKFILE: 'lockfile',
  BINARY: 'binary_file',
  CONFIG_EXCLUDED: 'config_excluded',
  NOT_INCLUDED: 'not_in_include_paths',
});

const SENSITIVE_BASENAME = [
  /^\.env(\..*)?$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.pypirc$/i,
  /^\.htpasswd$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^credentials?(\..*)?$/i,
  /^secrets?(\..*)?$/i,
  /\.(pem|key|p12|pfx|crt|cer|der|jks|keystore|kdbx|gpg|asc)$/i,
  /^service[-_]?account.*\.json$/i,
];

const DEPENDENCY_DIRS = ['node_modules', 'vendor', 'bower_components', 'third_party', '.venv', 'venv', '__pypackages__', 'Pods'];
const BUILD_DIRS = ['dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.output', 'target', '.cache', '.git', '.gradle', '.turbo'];
const LOCKFILES = new Set(['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'composer.lock', 'Gemfile.lock', 'poetry.lock', 'Cargo.lock', 'go.sum', 'bun.lockb']);
const GENERATED_SUFFIX = [/\.min\.(js|css)$/i, /\.map$/i, /\.generated\./i, /\.g\.(ts|dart)$/i, /\.snap$/i, /\.pb\.(go|js|ts)$/i, /_pb2\.py$/i];
const BINARY_EXT = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'tiff', 'pdf', 'zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'tar',
  'exe', 'dll', 'so', 'dylib', 'bin', 'class', 'jar', 'war', 'woff', 'woff2', 'ttf', 'otf', 'eot', 'mp3', 'mp4', 'mov',
  'avi', 'wav', 'ogg', 'webm', 'psd', 'sketch', 'fig', 'wasm', 'pyc', 'o', 'a', 'node', 'sqlite', 'db',
]);

/**
 * Convert a simple glob to an anchored RegExp. Supports `**`, `*` and `?`.
 * A pattern without a slash matches the basename at any depth.
 *
 * @param {string} glob
 * @returns {RegExp}
 */
export function globToRegExp(glob) {
  const hasSlash = glob.includes('/');
  let re = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i += 1;
        if (glob[i + 1] === '/') {
          i += 1;
          re += '(?:.*/)?';
        } else {
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(hasSlash ? `^${re}$` : `^(?:.*/)?${re}$`);
}

/**
 * Normalise a repository-relative path. Returns null when the path is unsafe
 * (absolute, traversal, NUL, or empty).
 *
 * @param {string} path
 * @returns {string | null}
 */
export function normalizePath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > 1024) return null;
  if (path.includes('\0')) return null;
  const p = path.replace(/\\/g, '/');
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return null;
  const parts = p.split('/');
  if (parts.some((seg) => seg === '..' || seg === '')) return null;
  return parts.filter((seg) => seg !== '.').join('/');
}

/**
 * @typedef {object} PathDecision
 * @property {boolean} allowed
 * @property {string} [reason] one of PATH_REASONS when not allowed
 * @property {string} [path] normalised path when it was valid
 */

/**
 * Decide whether a path may be reviewed.
 *
 * @param {string} rawPath
 * @param {{includePaths?: readonly string[], excludePaths?: readonly string[]}} [options]
 * @returns {PathDecision}
 */
export function evaluatePath(rawPath, { includePaths = [], excludePaths = [] } = {}) {
  const path = normalizePath(rawPath);
  if (path === null) return { allowed: false, reason: PATH_REASONS.UNSAFE_PATH };

  const segments = path.split('/');
  const base = segments[segments.length - 1];
  const dirs = segments.slice(0, -1);

  if (SENSITIVE_BASENAME.some((re) => re.test(base))) return { allowed: false, reason: PATH_REASONS.SENSITIVE, path };
  if (dirs.some((d) => d === '.ssh' || d === '.aws' || d === '.gnupg' || d === 'secrets' || d === '.secrets')) {
    return { allowed: false, reason: PATH_REASONS.SENSITIVE, path };
  }
  if (dirs.some((d) => DEPENDENCY_DIRS.includes(d))) return { allowed: false, reason: PATH_REASONS.DEPENDENCY, path };
  if (dirs.some((d) => BUILD_DIRS.includes(d))) return { allowed: false, reason: PATH_REASONS.BUILD_OUTPUT, path };
  if (LOCKFILES.has(base)) return { allowed: false, reason: PATH_REASONS.LOCKFILE, path };
  if (GENERATED_SUFFIX.some((re) => re.test(base))) return { allowed: false, reason: PATH_REASONS.GENERATED, path };
  const dot = base.lastIndexOf('.');
  if (dot > 0 && BINARY_EXT.has(base.slice(dot + 1).toLowerCase())) return { allowed: false, reason: PATH_REASONS.BINARY, path };

  if (excludePaths.some((g) => globToRegExp(g).test(path))) return { allowed: false, reason: PATH_REASONS.CONFIG_EXCLUDED, path };
  if (includePaths.length > 0 && !includePaths.some((g) => globToRegExp(g).test(path))) {
    return { allowed: false, reason: PATH_REASONS.NOT_INCLUDED, path };
  }
  return { allowed: true, path };
}
