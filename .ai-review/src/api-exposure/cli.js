#!/usr/bin/env node
/**
 * Public-API-access check.
 *
 *   node src/api-exposure/cli.js [--root <dir>] [--out <dir>]
 *        [--public <glob,glob>] [--auth-pattern <regex>]
 *        [--base-url <https://staging.example.com> [--param name=value]... [--include-pages]
 *         [--delay-ms 250] [--max-requests 100]]
 *        [--fail-on high|medium|none]
 *
 * Without --base-url it is a static scan only. With --base-url it also sends anonymous,
 * read-only GET requests, and the origin MUST be listed in PROBE_ALLOWED_ORIGINS.
 *
 * Exit codes: 0 done (or nothing at/above --fail-on), 1 bad configuration, 2 findings at/above --fail-on.
 */
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { SOURCE_EXTENSIONS, scanRoutes, shouldWalkDir } from './route-scanner.js';
import { ProbeConfigError, probeRoutes } from './probe.js';
import { buildFindings, buildSummary, renderMarkdown } from './report.js';

const MAX_FILES = 5000;
const MAX_FILE_BYTES = 300_000;

function parseArgs(argv) {
  const a = { root: '.', out: 'api-exposure-report', publicPaths: [], authPatterns: [], baseUrl: null, params: {}, includePages: false, delayMs: 250, maxRequests: 100, failOn: 'none' };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--root') a.root = argv[(i += 1)];
    else if (k === '--out') a.out = argv[(i += 1)];
    else if (k === '--public') a.publicPaths.push(...String(argv[(i += 1)]).split(',').map((s) => s.trim()).filter(Boolean));
    else if (k === '--auth-pattern') a.authPatterns.push(argv[(i += 1)]);
    else if (k === '--base-url') a.baseUrl = argv[(i += 1)];
    else if (k === '--param') {
      const [name, ...rest] = String(argv[(i += 1)]).split('=');
      if (/^[A-Za-z0-9_]+$/.test(name) && rest.length > 0) a.params[name] = rest.join('=');
    } else if (k === '--include-pages') a.includePages = true;
    else if (k === '--delay-ms') a.delayMs = Number(argv[(i += 1)]);
    else if (k === '--max-requests') a.maxRequests = Number(argv[(i += 1)]);
    else if (k === '--fail-on') a.failOn = argv[(i += 1)];
  }
  return a;
}

async function collectFiles(root) {
  const files = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (files.length >= MAX_FILES) return;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (shouldWalkDir(entry.name)) await walk(full);
      } else if (entry.isFile() && SOURCE_EXTENSIONS.includes(path.extname(entry.name))) {
        const info = await stat(full);
        if (info.size > MAX_FILE_BYTES) continue;
        files.push({ path: path.relative(root, full).split(path.sep).join('/'), text: await readFile(full, 'utf8') });
      }
    }
  };
  await walk(root);
  return files;
}

function log(msg) {
  process.stdout.write(`${msg}\n`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!['high', 'medium', 'none'].includes(args.failOn)) {
    log('--fail-on must be high, medium or none');
    return 1;
  }
  if (!Number.isFinite(args.delayMs) || args.delayMs < 0 || !Number.isInteger(args.maxRequests) || args.maxRequests < 1 || args.maxRequests > 500) {
    log('--delay-ms must be >= 0 and --max-requests must be 1-500');
    return 1;
  }
  let extraAuthPatterns;
  try {
    extraAuthPatterns = args.authPatterns.map((p) => new RegExp(p, 'i'));
  } catch {
    log('--auth-pattern is not a valid regular expression');
    return 1;
  }
  const root = path.resolve(args.root);
  const outDir = path.resolve(root, args.out);
  const rel = path.relative(root, outDir);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    log('--out must be inside --root');
    return 1;
  }

  const files = await collectFiles(root);
  const scan = scanRoutes(files, { publicPaths: args.publicPaths, extraAuthPatterns });
  log(`scanned ${scan.filesScanned} source files, found ${scan.routes.length} routes`);

  let probe = null;
  if (args.baseUrl) {
    const allowed = String(process.env.PROBE_ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    try {
      probe = await probeRoutes({
        baseUrl: args.baseUrl, allowedOrigins: allowed, routes: scan.routes, params: args.params,
        includePages: args.includePages, delayMs: args.delayMs, maxRequests: args.maxRequests,
      });
    } catch (err) {
      if (err instanceof ProbeConfigError) {
        log(`probe refused: ${err.message}`);
        return 1;
      }
      throw err;
    }
    log(`probed ${probe.target}: ${probe.requestsSent} anonymous GET requests`);
  }

  const findings = buildFindings(scan.routes, probe);
  const summary = buildSummary(scan, scan.routes, probe, findings);
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, 'api-exposure.json'), `${JSON.stringify({ summary, findings, routes: scan.routes, probe }, null, 2)}\n`);
  await writeFile(path.join(outDir, 'api-exposure.md'), renderMarkdown({ summary, findings, probe, routes: scan.routes }));
  log(`high: ${summary.findingsHigh}, medium: ${summary.findingsMedium}, live exposed: ${probe ? summary.liveExposedData : 'n/a'}; report in ${path.relative(process.cwd(), outDir) || '.'}`);

  const rank = { none: 99, high: 3, medium: 2 };
  if (args.failOn !== 'none' && findings.some((f) => (rank[f.severity] ?? 0) >= rank[args.failOn])) return 2;
  return 0;
}

try {
  process.exitCode = await main();
} catch (err) {
  process.stderr.write(`unexpected failure: ${err?.name ?? 'Error'}\n`);
  process.exitCode = 2;
}
