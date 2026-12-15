/**
 * Combines the static scan and (optional) live probe into findings and a report.
 * No response bodies or personal data are ever included: only counts, statuses,
 * route paths and field *names*.
 */
import { escapeMarkdown, inlineCode } from '../publish/markdown-safe.js';

const SEVERITY_ORDER = { high: 3, medium: 2, info: 1, none: 0 };

/**
 * @param {object[]} routes from scanRoutes()
 * @param {{results: object[], target: string, requestsSent: number, baseline: object} | null} probe
 */
export function buildFindings(routes, probe) {
  const byRoute = new Map((probe?.results ?? []).map((r) => [r.routeId, r]));
  const findings = [];
  for (const route of routes) {
    const live = byRoute.get(route.id) ?? null;
    const authFound = route.auth.status === 'auth_found';
    const exposed = live?.classification === 'exposed_data' || live?.classification === 'public_response';
    const base = { routeId: route.id, method: route.method, path: route.path, file: route.file, line: route.line };

    if (authFound && live?.classification === 'exposed_data') {
      findings.push({
        ...base, severity: 'high', type: 'auth_code_but_public',
        message: 'Auth-looking code exists, yet an anonymous request received data. The check may not run for this request path, or it may not enforce anything.',
        live: liveSummary(live),
      });
    } else if (!authFound && live?.classification === 'exposed_data') {
      findings.push({
        ...base, severity: route.intendedPublic ? 'info' : 'high', type: route.intendedPublic ? 'intended_public' : 'confirmed_public_data',
        message: route.intendedPublic
          ? 'Public on purpose (matches the allowed public paths).'
          : 'No auth check found in code, and an anonymous request received data. Confirmed publicly readable.',
        live: liveSummary(live),
      });
    } else if (!authFound && live && exposed) {
      findings.push({
        ...base, severity: route.intendedPublic ? 'info' : 'medium', type: 'public_response',
        message: 'No auth check found and an anonymous request got a response. Open the file to decide whether this is intended.',
        live: liveSummary(live),
      });
    } else if (live?.classification === 'shared_shell') {
      if (!authFound && !route.intendedPublic) {
        findings.push({
          ...base, severity: 'info', type: 'shared_shell',
          message: 'No auth check found, but the anonymous response is the same page several other routes return (likely a login, error or landing page). Confirm it shows no data.',
          live: liveSummary(live),
        });
      }
    } else if (!authFound && live?.classification === 'auth_required') {
      findings.push({
        ...base, severity: 'info', type: 'auth_enforced_elsewhere',
        message: 'No auth code in the route file, but the live site rejected an anonymous request. Auth is probably enforced by middleware, a gateway or a layout route.',
        live: liveSummary(live),
      });
    } else if (!authFound && (!live || ['not_probed', 'skipped_needs_param', 'duplicate', 'unreachable', 'catch_all', 'gone'].includes(live.classification))) {
      if (route.risk !== 'none') {
        findings.push({
          ...base, severity: route.risk, type: 'no_auth_found_static',
          message: route.intendedPublic
            ? 'Public on purpose (matches the allowed public paths).'
            : `No auth check found in code${live ? ` (not confirmed live: ${live.classification.replace(/_/g, ' ')})` : ''}. ${route.method === 'GET' || route.method === 'ANY' ? 'Read access' : 'State-changing access'} may be open to anyone.`,
          live: live ? liveSummary(live) : null,
        });
      }
    }
  }
  findings.sort((a, b) => SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity] || a.path.localeCompare(b.path));
  return findings;
}

function liveSummary(live) {
  return {
    classification: live.classification,
    status: live.status ?? null,
    contentType: live.contentType ?? null,
    bytes: live.bytes ?? null,
    records: live.json?.records ?? null,
    fieldNames: live.json?.keys ?? [],
    sensitiveFieldNames: live.json?.sensitiveFieldNames ?? [],
  };
}

export function buildSummary(scan, routes, probe, findings) {
  const count = (fn) => routes.filter(fn).length;
  const live = probe?.results ?? [];
  const lc = (c) => live.filter((r) => r.classification === c).length;
  return {
    filesScanned: scan.filesScanned,
    routesFound: routes.length,
    withAuthFound: count((r) => r.auth.status === 'auth_found'),
    noAuthFound: count((r) => r.auth.status !== 'auth_found'),
    intendedPublic: count((r) => r.intendedPublic),
    highRiskStatic: count((r) => r.risk === 'high'),
    probed: probe ? live.filter((r) => r.status != null).length : 0,
    liveExposedData: lc('exposed_data'),
    liveAuthRequired: lc('auth_required'),
    liveCatchAll: lc('catch_all'),
    liveSharedShell: lc('shared_shell'),
    liveSkipped: lc('skipped_needs_param') + lc('not_probed') + lc('duplicate'),
    findingsHigh: findings.filter((f) => f.severity === 'high').length,
    findingsMedium: findings.filter((f) => f.severity === 'medium').length,
  };
}

export function renderMarkdown({ summary, findings, probe, routes }) {
  const lines = [];
  lines.push('# API public-access report', '');
  lines.push('> **Read-only and advisory.** Static results are a heuristic read of the code. Live results come from anonymous GET requests only; no response data is stored or shown.', '');
  lines.push('| | |', '|---|---|');
  lines.push(`| Source files scanned | ${summary.filesScanned} |`);
  lines.push(`| Routes found | ${summary.routesFound} |`);
  lines.push(`| With an auth check in code | ${summary.withAuthFound} |`);
  lines.push(`| No auth check found | ${summary.noAuthFound} (${summary.intendedPublic} public on purpose) |`);
  if (probe) {
    lines.push(`| Live target | ${inlineCode(probe.target)} |`);
    lines.push(`| Requests sent | ${probe.requestsSent} |`);
    lines.push(`| Answered with data to an anonymous request | **${summary.liveExposedData}** |`);
    lines.push(`| Rejected anonymous request (login/401/403) | ${summary.liveAuthRequired} |`);
    lines.push(`| Same shared page as other routes (likely login/error page) | ${summary.liveSharedShell} |`);
    if (probe.baseline.catchAll) lines.push('| Note | The site answers 200 for paths that do not exist; matching results were ignored |');
  } else {
    lines.push('| Live probe | not run (static scan only) |');
  }
  lines.push('');
  lines.push('## Findings', '');
  if (findings.length === 0) {
    lines.push('No findings. This is not a guarantee: routes created dynamically or outside the supported styles are not seen.', '');
  } else {
    lines.push('| Severity | Method | Route | Where | What we found |', '|---|---|---|---|---|');
    for (const f of findings) {
      const fields = f.live?.sensitiveFieldNames?.length ? ` Sensitive-looking fields: ${f.live.sensitiveFieldNames.map((n) => inlineCode(n, 40)).join(', ')}.` : '';
      const records = f.live?.records != null ? ` ${f.live.records} record(s) returned.` : '';
      lines.push(`| ${f.severity} | ${f.method} | ${inlineCode(f.path)} | ${inlineCode(`${f.file}:${f.line}`)} | ${escapeMarkdown(f.message, 400)}${records}${fields} |`);
    }
    lines.push('');
  }
  lines.push('## Limits of this check', '');
  lines.push('- "Auth check found" means auth-looking code is present, not that it is correct.');
  lines.push('- Routes mounted under a prefix elsewhere (e.g. `app.use("/api", router)`) are listed with their file-relative path; live results for them may be a miss.');
  lines.push('- Only GET is sent. State-changing routes are listed from code only and are never called.');
  lines.push('- Routes with `:param` or wildcard segments are skipped unless you provide a value you are allowed to use.');
  void routes;
  return `${lines.join('\n')}\n`;
}
