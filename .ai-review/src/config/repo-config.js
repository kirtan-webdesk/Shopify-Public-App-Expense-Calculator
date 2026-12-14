/**
 * Repository-level review configuration (`.ai-review.json`).
 *
 * SECURITY: this file lives in the repository being reviewed, so a pull request
 * could try to change it. It is therefore read from the BASE commit only (never
 * the PR head) and may only make the review STRICTER than the central
 * configuration: more excluded paths, a narrower include list, a higher
 * confidence threshold, fewer inline comments, or AI turned off. It can never
 * enable AI, raise limits, allow forks or change who may be reviewed.
 */
import { z } from 'zod';
import { confidenceRank } from '../findings/model.js';

export const REPO_CONFIG_PATH = '.ai-review.json';

const RepoConfigSchema = z.strictObject({
  version: z.literal(1).optional(),
  excludePaths: z.array(z.string().min(1).max(200)).max(100).optional(),
  includePaths: z.array(z.string().min(1).max(200)).max(100).optional(),
  confidenceThreshold: z.enum(['low', 'medium', 'high']).optional(),
  maxInlineComments: z.number().int().min(0).max(50).optional(),
  aiEnabled: z.boolean().optional(),
});

/**
 * Parse raw `.ai-review.json` text.
 *
 * @param {string | null} text null when the file does not exist
 * @returns {{status: 'absent'} | {status: 'invalid', code: string} | {status: 'ok', value: z.infer<typeof RepoConfigSchema>}}
 */
export function parseRepoConfig(text) {
  if (text === null) return { status: 'absent' };
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return { status: 'invalid', code: 'malformed_json' };
  }
  const parsed = RepoConfigSchema.safeParse(json);
  return parsed.success ? { status: 'ok', value: parsed.data } : { status: 'invalid', code: 'schema_invalid' };
}

/**
 * Merge a parsed repo config into the central config, stricter-only.
 *
 * @param {import('./config.js').ReviewConfig} config
 * @param {{status: string, value?: z.infer<typeof RepoConfigSchema>}} repo
 * @returns {import('./config.js').ReviewConfig}
 */
export function applyRepoConfig(config, repo) {
  if (repo.status !== 'ok' || !repo.value) return config;
  const v = repo.value;

  const ai = { ...config.ai };
  Object.defineProperty(ai, 'apiKey', { value: config.ai.apiKey, enumerable: false });
  if (v.aiEnabled === false) ai.enabled = false;
  if (v.confidenceThreshold && confidenceRank(v.confidenceThreshold) > confidenceRank(ai.confidenceThreshold)) {
    ai.confidenceThreshold = v.confidenceThreshold;
  }

  const publish = { maxInlineComments: Math.min(config.publish.maxInlineComments, v.maxInlineComments ?? config.publish.maxInlineComments) };
  Object.defineProperty(publish, 'githubToken', { value: config.publish.githubToken, enumerable: false });

  const includePaths = v.includePaths && v.includePaths.length > 0
    ? (config.sanitize.includePaths.length > 0 ? config.sanitize.includePaths.filter((p) => v.includePaths.includes(p)) : v.includePaths)
    : config.sanitize.includePaths;

  return Object.freeze({
    ...config,
    ai: Object.freeze(ai),
    publish: Object.freeze(publish),
    sanitize: Object.freeze({
      includePaths: Object.freeze([...includePaths]),
      excludePaths: Object.freeze([...new Set([...config.sanitize.excludePaths, ...(v.excludePaths ?? [])])]),
    }),
  });
}
