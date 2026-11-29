# @xeplr/setup — map

Settings that never fail a deploy: a settings schema built from the `requiredEnv` lists packages
export, `prepare()` that fills an env file once (generated secrets, derived values, never a set value
overwritten), and setup mode — one page on the app's own port, behind a one-time code in a file —
when core settings are missing. Feature settings missing → feature off, reported by `status()`.
Used by `@xeplr/base-apis` (`createApp({ setup })`, `checkEnv(.., { setup })`) and BI. No dependencies; `pg` optional peer.

## Where things are
- `index.js` — exports only.
- `lib/schema.js` — `normalize()` (refusals: duplicate, bad kind, generated/derived database name or path), `fromRequired(lists, about, extra)`, `missing(schema, env, { required })` (strict: unset generated/derivable values count until prepare() wrote them), `fields()` (what the page asks; never a secret's value), `status()` (needs carry `reason`; `off: 'choice'|'needs'`, `switch`), `chosenOff()` (features whose `features[f].switch` holds its off value — their settings not needed), `problem(s, value, env)` (absolute `where: 'path'`, `validate(value, env)`), `verify()` (async per-setting `verify`, e.g. an unreadable encrypted login). A set-but-wrong optional value is listed (its feature goes off); reasons never quote values.
- `lib/prepare.js` — `prepare(file, schema, { storage })` → `{ filled, changed, needed }`; generators `hex`, `password`; `note` files (FIRST_LOGIN); `clears` after all derivations.
- `lib/serve.js` — `serve(opts)` plain `http` server: `/setup` page, `/setup/status`, `/setup/unlock|check|save`, 503 else; `invalid` (set but unusable → treated as unset, blanked on save), `ensureCode()`, `routeOf()` (works under `/api/setup`), `statusHandler()`, `RESTART_CODE` 75.
- `lib/page.js` — the HTML page (inline CSS/JS, `xeplr-setup-*` classes, dark default).
- `lib/checks.js` — `postgres()` login check (timeout in the DB + abort), `runChecks()`.
- `lib/wait.js` — `waitForSetup()` for an app's other processes.
- `lib/settings.js` — `settingsRouter(opts)` the settings screen of a RUNNING app (GET list, POST `/check`, POST save; plain handler, mounted behind the app's own gate — no auth here); `lockedWhy()` (generated / derived-with-inputs / `locked`); `accepted()` refusals + switching a feature on needs its settings in the same change + re-derivation (blank derived values whose inputs changed; all `from` inputs required); `save()` setValues → prepare → missing/verify (else restore) → `onChange` audit (else restore, 500) → `alsoWrite` → answer → `onRestart` (exit 75). `restartOnChange()` — `fs.watchFile` (persistent: false) for other processes.
- `lib/envFile.js` — dotenv-compatible `readEnv/parse/setValue/setValues/writeEnv/quote/unquote`.

## Flow
Boot → `missing()` → core empty: run the app (`status()` for features) | core missing: `serve()` → `prepare()` first (nothing left → restart at once) → code file → person opens `/setup`, types code → `unlock` → fields → `check` (pg) → `save` → `setValues(envFile)` → `prepare()` → copy `changed` to `alsoWrite` → delete code → `onDone` (exit 75) → service manager restarts the app. Other processes: `waitForSetup()` → exit 75 when the file is complete.
Running app: `settingsRouter` GET → settings (secrets: `set` only) → POST values → refusals → live checks → write atomically → prepare → complete? (else put back) → `onChange` audit (else put back) → `alsoWrite` → answer → exit 75; other processes `restartOnChange()` → exit 75.

## Rules and traps
- Secrets never printed or logged; `filled` names settings, never values; the code is only in its file.
- Never default a database name or storage root: `where: 'database'` is always asked; `where: 'path'` absolute; derived beside the env file only with `prepare(.., { storage: true })`.
- Only asked field names are accepted on save, no line breaks (env injection). The settings screen: only editable schema names; generated values never editable (ENCRYPTION_KEY).
- Settings screen responses never carry a secret's value, hash or length — `set` only. Audit = names only. No `onChange` → `settingsRouter` throws (every change is audited).
- `writeEnv` is atomic (temp + fsync + rename, through a symlink) — keep it that way: other processes read the file while it is written.
- `prepare()` never overwrites a set value except through a setting's own `correct()`.
- The wait timer is intentionally not `unref()`ed (keeps the waiting process alive); everything else is (the settings restart timer, `restartOnChange`'s watch).
- A feature with a `switch` set off is never hidden: status and the settings screen keep it, so it can be switched back on.
- `var` + CommonJS.

## Test
- `npm test` (`node --test test/*.test.js`; `settings.test.js` = the settings screen) — temp dirs, real HTTP, real Postgres login: `PG_HOST=localhost PG_PORT=5432 PG_USER=vikasbhandari PG_PASSWORD= npm test`.
