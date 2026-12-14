/**
 * Configuration loading and validation.
 *
 * Settings come from environment variables only. Validation produces safe error
 * messages: they name the variable and the rule, never the value, so a
 * mistyped secret cannot leak through an error message or log line.
 *
 * AI review is OFF by default and cannot be enabled unless the provider has been
 * explicitly marked as approved (AI_PROVIDER_APPROVED=true), as required by the
 * SOW (section 9.1) before any source code may leave the repository.
 */

const REPO_PATTERN = /^(?!\.{1,2}\/)[A-Za-z0-9_.-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;
const CONFIDENCE_LEVELS = ['low', 'medium', 'high'];

/** Thrown when configuration is invalid. `problems` never contains values. */
export class ConfigError extends Error {
  /** @param {string[]} problems */
  constructor(problems) {
    super(`Invalid configuration: ${problems.join('; ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

function isBlank(value) {
  return value === undefined || value === null || String(value).trim() === '';
}

function readBool(env, name, fallback, problems) {
  if (isBlank(env[name])) return fallback;
  const v = String(env[name]).trim().toLowerCase();
  if (v === 'true') return true;
  if (v === 'false') return false;
  problems.push(`${name}: must be "true" or "false"`);
  return fallback;
}

function readInt(env, name, { fallback, min, max }, problems) {
  if (isBlank(env[name])) return fallback;
  const raw = String(env[name]).trim();
  if (!/^\d+$/.test(raw)) {
    problems.push(`${name}: must be a whole number`);
    return fallback;
  }
  const n = Number(raw);
  if (n < min || n > max) {
    problems.push(`${name}: must be between ${min} and ${max}`);
    return fallback;
  }
  return n;
}

function readList(env, name) {
  if (isBlank(env[name])) return [];
  return String(env[name])
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Load and validate configuration from an environment object.
 *
 * @param {Record<string, string | undefined>} [env] defaults to process.env
 * @returns {Readonly<ReviewConfig>} frozen configuration
 * @throws {ConfigError} when any setting is invalid (message contains no values)
 */
export function loadConfig(env = process.env) {
  const problems = [];

  const repositories = readList(env, 'ALLOWED_REPOSITORIES');
  if (repositories.length === 0) {
    problems.push('ALLOWED_REPOSITORIES: at least one owner/repo is required');
  }
  for (const repo of repositories) {
    if (!REPO_PATTERN.test(repo)) {
      problems.push('ALLOWED_REPOSITORIES: every entry must look like owner/repo');
      break;
    }
  }

  const aiEnabled = readBool(env, 'AI_REVIEW_ENABLED', false, problems);
  const providerApproved = readBool(env, 'AI_PROVIDER_APPROVED', false, problems);
  const provider = isBlank(env.AI_PROVIDER) ? '' : String(env.AI_PROVIDER).trim();
  const model = isBlank(env.AI_MODEL) ? '' : String(env.AI_MODEL).trim();
  const apiKey = isBlank(env.AI_API_KEY) ? '' : String(env.AI_API_KEY);

  const confidenceRaw = isBlank(env.AI_REVIEW_CONFIDENCE_THRESHOLD)
    ? 'medium'
    : String(env.AI_REVIEW_CONFIDENCE_THRESHOLD).trim().toLowerCase();
  if (!CONFIDENCE_LEVELS.includes(confidenceRaw)) {
    problems.push('AI_REVIEW_CONFIDENCE_THRESHOLD: must be low, medium or high');
  }

  if (aiEnabled) {
    if (!providerApproved) {
      problems.push('AI_REVIEW_ENABLED: requires AI_PROVIDER_APPROVED=true (provider approval is mandatory before code is sent)');
    }
    if (!provider) problems.push('AI_PROVIDER: required when AI_REVIEW_ENABLED=true');
    if (!model) problems.push('AI_MODEL: required when AI_REVIEW_ENABLED=true');
    if (!apiKey) problems.push('AI_API_KEY: required when AI_REVIEW_ENABLED=true');
  }

  const ai = {
    enabled: aiEnabled,
    providerApproved,
    provider,
    model,
    timeoutMs: readInt(env, 'AI_REVIEW_TIMEOUT_MS', { fallback: 60_000, min: 1_000, max: 600_000 }, problems),
    maxOutputTokens: readInt(env, 'AI_REVIEW_MAX_OUTPUT_TOKENS', { fallback: 4_000, min: 256, max: 64_000 }, problems),
    confidenceThreshold: CONFIDENCE_LEVELS.includes(confidenceRaw) ? confidenceRaw : 'medium',
  };
  // Non-enumerable so JSON.stringify / spread / logging cannot leak it.
  Object.defineProperty(ai, 'apiKey', { value: apiKey, enumerable: false });

  const limits = {
    maxFiles: readInt(env, 'AI_REVIEW_MAX_FILES', { fallback: 50, min: 1, max: 1_000 }, problems),
    maxDiffBytes: readInt(env, 'AI_REVIEW_MAX_DIFF_BYTES', { fallback: 200_000, min: 1_000, max: 5_000_000 }, problems),
    maxFileBytes: readInt(env, 'AI_REVIEW_MAX_FILE_BYTES', { fallback: 60_000, min: 500, max: 1_000_000 }, problems),
    maxSecretEventsPerFile: readInt(env, 'AI_REVIEW_MAX_SECRET_EVENTS_PER_FILE', { fallback: 5, min: 1, max: 100 }, problems),
  };

  const publish = {
    maxInlineComments: readInt(env, 'MAX_INLINE_COMMENTS', { fallback: 10, min: 0, max: 50 }, problems),
  };
  Object.defineProperty(publish, 'githubToken', {
    value: isBlank(env.GITHUB_TOKEN) ? '' : String(env.GITHUB_TOKEN),
    enumerable: false,
  });

  if (problems.length > 0) throw new ConfigError(problems);

  return Object.freeze({
    repositories: Object.freeze(repositories.map((r) => r.toLowerCase())),
    allowForkPrs: readBool(env, 'ALLOW_FORK_PRS', false, []),
    allowedActions: Object.freeze(['opened', 'reopened', 'synchronize']),
    ai: Object.freeze(ai),
    limits: Object.freeze(limits),
    publish: Object.freeze(publish),
    sanitize: Object.freeze({
      includePaths: Object.freeze(readList(env, 'INCLUDE_PATHS')),
      excludePaths: Object.freeze(readList(env, 'EXCLUDE_PATHS')),
    }),
    configVersion: isBlank(env.REVIEW_CONFIG_VERSION) ? '1' : String(env.REVIEW_CONFIG_VERSION).trim(),
  });
}

/**
 * A copy of the configuration that is safe to store in metrics/artifacts.
 * Contains no credentials.
 *
 * @param {ReviewConfig} config
 * @returns {object}
 */
export function toSafeSummary(config) {
  return {
    configVersion: config.configVersion,
    repositories: [...config.repositories],
    allowForkPrs: config.allowForkPrs,
    ai: {
      enabled: config.ai.enabled,
      provider: config.ai.provider || null,
      model: config.ai.model || null,
      confidenceThreshold: config.ai.confidenceThreshold,
      timeoutMs: config.ai.timeoutMs,
      maxOutputTokens: config.ai.maxOutputTokens,
    },
    limits: { ...config.limits },
    maxInlineComments: config.publish.maxInlineComments,
  };
}

/**
 * @typedef {object} ReviewConfig
 * @property {readonly string[]} repositories lower-cased owner/repo allowlist
 * @property {boolean} allowForkPrs
 * @property {readonly string[]} allowedActions
 * @property {{enabled:boolean, providerApproved:boolean, provider:string, model:string, timeoutMs:number, maxOutputTokens:number, confidenceThreshold:'low'|'medium'|'high', apiKey:string}} ai
 * @property {{maxFiles:number, maxDiffBytes:number, maxFileBytes:number, maxSecretEventsPerFile:number}} limits
 * @property {{maxInlineComments:number, githubToken:string}} publish
 * @property {{includePaths:readonly string[], excludePaths:readonly string[]}} sanitize
 * @property {string} configVersion
 */
