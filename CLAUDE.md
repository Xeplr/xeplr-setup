# @xeplr/setup — map

Settings that never fail a deploy: a settings schema built from the `requiredEnv` lists packages
export, `prepare()` that fills an env file once (generated secrets, derived values, never a set value
overwritten), and setup mode — one page on the app's own port, behind a one-time code in a file —
when core settings are missing. Feature settings missing → feature off, reported by `status()`.
Used by `@xeplr/base-apis` (`createApp({ setup })`, `checkEnv(.., { setup })`) and BI. No dependencies; `pg` optional peer.

## Where things are
- `index.js` — exports only.
- `lib/schema.js` — `normalize()` (refusals: duplicate, bad kind, generated/derived database name or path), `fromRequired(lists, about, extra)`, `missing(schema, env, { required })` (strict: unset generated/derivable values count until prepare() wrote them), `fields()` (what the page asks; never a secret's value), `status()` (needs carry `reason`), `problem(s, value, env)` (absolute `where: 'path'`, `validate(value, env)`), `verify()` (async per-setting `verify`, e.g. an unreadable encrypted login). A set-but-wrong optional value is listed (its feature goes off); reasons never quote values.
- `lib/prepare.js` — `prepare(file, schema, { storage })` → `{ filled, changed, needed }`; generators `hex`, `password`; `note` files (FIRST_LOGIN); `clears` after all derivations.
- `lib/serve.js` — `serve(opts)` plain `http` server: `/setup` page, `/setup/status`, `/setup/unlock|check|save`, 503 else; `invalid` (set but unusable → treated as unset, blanked on save), `ensureCode()`, `routeOf()` (works under `/api/setup`), `statusHandler()`, `RESTART_CODE` 75.
- `lib/page.js` — the HTML page (inline CSS/JS, `xeplr-setup-*` classes, dark default).
- `lib/checks.js` — `postgres()` login check (timeout in the DB + abort), `runChecks()`.
- `lib/wait.js` — `waitForSetup()` for an app's other processes.
- `lib/envFile.js` — dotenv-compatible `readEnv/parse/setValue/setValues/writeEnv/quote/unquote`.

## Flow
Boot → `missing()` → core empty: run the app (`status()` for features) | core missing: `serve()` → `prepare()` first (nothing left → restart at once) → code file → person opens `/setup`, types code → `unlock` → fields → `check` (pg) → `save` → `setValues(envFile)` → `prepare()` → copy `changed` to `alsoWrite` → delete code → `onDone` (exit 75) → service manager restarts the app. Other processes: `waitForSetup()` → exit 75 when the file is complete.

## Rules and traps
- Secrets never printed or logged; `filled` names settings, never values; the code is only in its file.
- Never default a database name or storage root: `where: 'database'` is always asked; `where: 'path'` absolute; derived beside the env file only with `prepare(.., { storage: true })`.
- Only asked field names are accepted on save, no line breaks (env injection).
- `prepare()` never overwrites a set value except through a setting's own `correct()`.
- The wait timer is intentionally not `unref()`ed (keeps the waiting process alive); everything else is.
- `var` + CommonJS.

## Test
- `npm test` (`node --test test/*.test.js`) — temp dirs, real HTTP, real Postgres login: `PG_HOST=localhost PG_PORT=5432 PG_USER=vikasbhandari PG_PASSWORD= npm test`.
