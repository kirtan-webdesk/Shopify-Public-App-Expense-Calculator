# API public-access check

> In this repository the tool is vendored, so run it from the repository root as
> `node .ai-review/src/api-exposure/cli.js --root .` (or `npm run api-exposure --prefix .ai-review -- --root .`).
> It is never run by CI. Reports are written to a folder you name with `--out`; delete it when done.

Answers one question: **which API endpoints in this repository answer to someone who is not logged in?**
It has two parts that can be used together.

## 1. Static route scan (no network)

Reads the source code, lists every route it understands, and reports whether auth-looking code is present.

Supported styles: Express/Fastify-style `app.get('/x', ...)`, file-based `routes/` folders (`loader` = GET,
`action` = writes), `app/**/route.ts` handlers, `pages/api/**` handlers.

```powershell
node src/api-exposure/cli.js --root <repo folder> --out api-exposure-report
```

Result per route: `auth_found` or `no_auth_found`, plus a risk level:

| Risk | Meaning |
|---|---|
| high | no auth found and the route changes data, or its path looks sensitive (users, orders, admin, tokens...) |
| medium | no auth found on a read route |
| info | no auth found but the path is public on purpose (`/health`, `/robots.txt`, or `--public` globs) |

"Auth found" means auth-looking code exists (e.g. `authenticate...()`, `requireAuth`, `isAuthorized...()`,
a bearer/`authorization` header check). It does not prove the check is correct. Add project-specific names
with `--auth-pattern <regex>` (repeatable).

## 2. Live probe (optional, owner-authorised targets only)

Sends **anonymous GET requests** to your deployed staging/dev site to confirm what a browser visitor would get.

```powershell
$env:PROBE_ALLOWED_ORIGINS = "https://staging.example.com"
node src/api-exposure/cli.js --root <repo folder> --base-url https://staging.example.com
```

Built-in limits (not options):

- Only `GET`. Routes that change data are never called.
- The origin must be listed in `PROBE_ALLOWED_ORIGINS`; https only (http only for localhost); IP-address targets are refused.
- No cookies, no `Authorization` header, no redirects followed off the site.
- Bounded: `--max-requests` (default 100), `--delay-ms` between requests (default 250), 8 s timeout, 64 KB body cap.
- Routes with `:param` or wildcards are skipped unless you pass `--param id=<value you may use>`. Ids are never guessed.
- A path that cannot exist is requested first; if the site answers 200 to it, matching answers are ignored (single-page apps).
- **Response data is never stored or printed.** The report keeps only status, size, record count and field *names*
  (flagging names like `email` or `phone`), so the report itself cannot leak personal data.

Only run it against a site you own or are authorised to test, and prefer staging.

## Reading the findings

| Finding | What it means |
|---|---|
| `confirmed_public_data` (high) | no auth in code and an anonymous request received data |
| `auth_code_but_public` (high) | auth-looking code exists, yet an anonymous request received data: the check may not run or enforce anything |
| `auth_enforced_elsewhere` (info) | no auth in the route file, but the live site rejected the request (middleware or gateway) |
| `no_auth_found_static` | code-only result; not confirmed live |
| `intended_public` (info) | matches the public allowlist |

## Options

`--root`, `--out` (must stay inside root), `--public <globs>`, `--auth-pattern <regex>`, `--base-url`, `--param name=value`,
`--include-pages`, `--delay-ms`, `--max-requests`, `--fail-on high|medium|none` (exit code 2 when met; default `none`).

## Known limits

- Routes mounted under a prefix elsewhere (`app.use('/api', router)`) are listed with their file-relative path.
- Dynamically built routes and styles not listed above are not seen.
- File-level auth detection cannot tell which handler in a file the check protects.
