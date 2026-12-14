#!/usr/bin/env node
/**
 * CLI entrypoint used by the GitHub Actions workflow.
 *
 *   node src/cli.js review   [--dry-run] [--checks <file>] [--out <dir>]
 *   node src/cli.js feedback [--out <dir>]
 *
 * Exit codes: 0 reviewed / ignored / stale (nothing wrong), 1 configuration or
 * payload error, 2 the PR could NOT be fully reviewed (diff unavailable, or an
 * unexpected failure). An AI outage is reported in the summary and is not an
 * error: other CI checks stay unaffected.
 */
import { mkdir, readFile, stat, writeFile, appendFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { ConfigError, loadConfig, toSafeSummary } from './config/config.js';
import { createLogger } from './log/logger.js';
import { createGitHubClient } from './github/client.js';
import { createProvider } from './ai/provider-registry.js';
import { ProviderNotAvailableError } from './ai/errors.js';
import { runReview } from './pipeline.js';
import { collectKnownFindingIds, processFeedbackEvent } from './feedback/feedback.js';

const MAX_REPORT_BYTES = 5_000_000;

function parseArgs(argv) {
  const args = { dryRun: false, checks: null, out: 'review-artifacts' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--checks') args.checks = argv[(i += 1)];
    else if (argv[i] === '--out') args.out = argv[(i += 1)];
  }
  return args;
}

/** Resolve a path and ensure it stays inside the workspace. */
function insideWorkspace(workspace, p) {
  const resolved = path.resolve(workspace, p);
  const rel = path.relative(workspace, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('path escapes the workspace');
  return resolved;
}

async function readText(file) {
  const info = await stat(file);
  if (info.size > MAX_REPORT_BYTES) throw new Error('report too large');
  return readFile(file, 'utf8');
}

/**
 * checks file: [{"name":"eslint","kind":"eslint-json","outcome":"success","report":"eslint.json"}]
 * Missing report files are passed on as null so the check becomes "unavailable", never "clean".
 */
async function loadChecks(file, workspace, logger) {
  if (!file) return [];
  const specs = JSON.parse(await readText(insideWorkspace(workspace, file)));
  if (!Array.isArray(specs)) throw new Error('checks file must be a JSON array');
  const out = [];
  for (const s of specs) {
    let reportText = null;
    if (typeof s.report === 'string') {
      try {
        reportText = await readText(insideWorkspace(workspace, s.report));
      } catch {
        logger.warn('check report could not be read', { check: String(s.name).slice(0, 60) });
      }
    }
    out.push({ name: String(s.name), kind: String(s.kind), outcome: s.outcome, reportText });
  }
  return out;
}

async function main() {
  const [command = 'review', ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  const logger = createLogger({ level: process.env.LOG_LEVEL === 'debug' ? 'debug' : 'info', sink: (line) => process.stdout.write(`${line}\n`) });
  const workspace = path.resolve(process.env.GITHUB_WORKSPACE ?? process.cwd());

  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      logger.error('invalid configuration', { problems: err.problems });
      return 1;
    }
    throw err;
  }
  logger.info('configuration loaded', toSafeSummary(config));

  const eventPath = process.env.GITHUB_EVENT_PATH;
  const eventName = process.env.GITHUB_EVENT_NAME ?? '';
  if (!eventPath) {
    logger.error('GITHUB_EVENT_PATH is not set');
    return 1;
  }
  let payload;
  try {
    payload = JSON.parse(await readText(eventPath));
  } catch {
    logger.error('event payload unreadable');
    return 1;
  }

  const repository = String(payload?.repository?.full_name ?? '');
  if (!config.publish.githubToken) {
    logger.error('GITHUB_TOKEN is required');
    return 1;
  }
  let client;
  try {
    client = createGitHubClient({ token: config.publish.githubToken, repository });
  } catch {
    logger.error('event payload has no valid repository');
    return 1;
  }

  let outDir;
  try {
    outDir = insideWorkspace(workspace, args.out);
  } catch {
    logger.error('output directory must be inside the workspace');
    return 1;
  }
  await mkdir(outDir, { recursive: true });

  if (command === 'feedback') {
    const prNumber = eventName === 'issue_comment' ? payload?.issue?.number : payload?.pull_request?.number;
    if (!Number.isInteger(prNumber)) {
      logger.info('feedback event ignored', { reason: 'no_pull_request' });
      return 0;
    }
    const [issueComments, reviewComments] = await Promise.all([client.listIssueComments(prNumber), client.listReviewComments(prNumber)]);
    const known = collectKnownFindingIds([...issueComments, ...reviewComments]);
    const result = processFeedbackEvent({ eventName, payload }, config, { knownFindingIds: known });
    logger.info('feedback processed', { status: result.status, reason: result.reason ?? null });
    if (result.status === 'recorded') await appendFile(path.join(outDir, 'feedback.jsonl'), `${JSON.stringify(result.record)}\n`);
    return 0;
  }

  if (command !== 'review') {
    logger.error('unknown command', { command: command.slice(0, 20) });
    return 1;
  }

  let provider = null;
  if (config.ai.enabled) {
    try {
      provider = createProvider(config);
    } catch (err) {
      if (!(err instanceof ProviderNotAvailableError)) throw err;
      logger.error('ai provider not available', { provider: config.ai.provider });
      return 1;
    }
  }

  const checks = await loadChecks(args.checks, workspace, logger);
  const serverUrl = process.env.GITHUB_SERVER_URL;
  const logsUrl = serverUrl === 'https://github.com' && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
    ? `${serverUrl}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : undefined;

  const result = await runReview({ event: { eventName, payload }, config, client, provider, checks, logger, dryRun: args.dryRun, rootDir: workspace, logsUrl });

  if (result.metrics) await writeFile(path.join(outDir, 'metrics.json'), `${JSON.stringify(result.metrics, null, 2)}\n`);
  if (result.summaryMarkdown && process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${result.summaryMarkdown}\n`);
  if (args.dryRun && result.summaryMarkdown) await writeFile(path.join(outDir, 'summary.md'), result.summaryMarkdown);

  if (result.outcome === 'invalid') return 1;
  if (result.outcome === 'failed') return 2;
  return 0;
}

try {
  process.exitCode = await main();
} catch (err) {
  process.stderr.write(`unexpected failure: ${err?.name ?? 'Error'}\n`);
  process.exitCode = 2;
}
