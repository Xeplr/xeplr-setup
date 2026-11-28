# @xeplr/setup

**A deploy never fails because of settings.** An app describes its settings
once; this package fills in everything that can be worked out, and when
something only a person knows is still missing, the app does not exit — it
serves **one setup page on its own port** (`/setup`), protected by a one-time
code, and restarts into the normal app once the page is filled in. A missing
setting for an optional feature never stops the app: that feature is reported
off, and the UI can say which setting it needs.

Nobody hand-writes the env file. It is created and kept by the app.

```
npm install @xeplr/setup
```

`pg` is an optional peer dependency — only for the built-in database login check.

## The schema

```js
var setup = require('@xeplr/setup');

var schema = setup.fromRequired(
  {
    core:   [...require('@xeplr/auth').requiredEnv, 'DB_API', 'BI_CONNECTION'],   // without these, setup mode
    automl: ['XEPLR_ML_MAX_MEMORY_MB', 'XEPLR_ML_TOTAL_MEMORY_MB']             // without these, AutoML is off
  },
  {   // what each name is — anything not described is a core, asked setting
    ENCRYPTION_KEY: { kind: 'generated', generate: 'hex', secret: true },
    DB_HOST:        { input: true, label: 'Database host' },
    DB_PASSWORD:    { input: true, secret: true, label: 'Database password' },
    BI_CONNECTION:  { kind: 'derived', from: ['DB_HOST', 'DB_USER', 'DB_PASSWORD'], clears: ['DB_PASSWORD'],
                      derive: function(v) { return encrypt(...); } },
    DB_API:         { where: 'database', label: 'Database name' }
  },
  { features: { automl: { label: 'AutoML' } }, checks: [setup.checks.postgres()] }
);
```

Build the lists from the `requiredEnv` lists packages already export (one list
per capability — those are your features), so a library's new requirement
shows up without anyone re-listing it.

| field | meaning |
|---|---|
| `kind: 'generated'` | made once (`generate: 'hex'`, `'password'` or a function) and then kept. A new key would make every encrypted value unreadable. `note: { file, label, text(value, values) }` writes it to a file beside the env file (0600) instead of anywhere printed. |
| `kind: 'derived'` | worked out from `from` (all needed) by `derive(values, ctx)`; `ctx = { dir, storage }`. `uses` lists optional inputs shown with it (a port). `clears` names inputs emptied once every derivation ran (a plain password lives only until it is encrypted). `correct(value)` may fix a set value known to be wrong. |
| `kind: 'asked'` | only a person knows it. `input: true`: only feeds derived settings, asked while they are missing. |
| `optional: true` | any kind: never required while unset — an input that may stay as it is (a port), a derived value that may stay empty (a log folder), an on/off switch. **Set wrongly** (a typo in a switch) it is listed, so its feature goes off saying why. |
| `feature` | set by `fromRequired` from the list it came from. Missing → that feature is off, the app runs. No feature → core. |
| `where` | `'database'` (a database name: always asked, never derived or generated — schema refuses) or `'path'` (a storage root: must be absolute; never generated). |
| `validate(value, env)` | returns why a set value cannot be used (a placeholder address, not a number, more than another limit) — it then counts as missing, and the reason is reported. A reason never quotes the value. |
| `verify(value, env)` | async check that cannot run synchronously (can this encrypted login be read with this key?); run by `verify(schema, env)`. |
| `secret` | its value never leaves the server: the page shows it empty. |

**Where data lives is never defaulted.** A database name is asked; a storage
path is asked, or derived beside the env file only when the caller passes
`storage: true` to `prepare()` (a deploy layout that keeps data beside the
long-lived env file).

## API

- `missing(schema, env, { required })` → `{ core: [names], features: { name: [names] } }` — what this process still lacks, strictly: an unset generated value is listed by its own name, a derived one by the inputs a person must give (or its own name when the inputs are there — `prepare()` writes it, and if it cannot, the page asks it directly). After `prepare()` only what a person must supply is left. `optional` settings and `input`s are never listed on their own.
- `missing()` also returns `reasons: { name: why }` for values that are set but wrong.
- `verify(schema, env)` → `Promise<[{ name, feature, reason }]>` — the async `verify` checks. A core one failing means setup mode (pass them to `serve({ invalid })`); a feature's, that feature off.
- `status(schema, env)` → `{ mode: 'setup'|'running', features: { name: { on, label, help, needs: [{ name, label, reason? }] } } }` — names, labels and reasons only, never values.
- `prepare(envFile, schema, { storage })` → `{ filled, changed, needed }` — generates, derives, corrects; never overwrites a set value; writes the file 0600; reports names only.
- `serve({ port, envFile, schema, codeFile, alsoWrite, invalid, title, appName, onDone, log })` — `invalid`: names (or `{ name, reason }`) found set but unusable; treated as unset, so the page asks again for what they are made from, and saving replaces them → `Promise<{ server, codeFile, close }>` — setup mode (below).
- `statusHandler(schema, { env })` — `(req, res)` handler for `GET /setup/status` in the running app; `env` is the settings as found at boot (default `process.env`), for an app that then switches features off in its own env.
- `waitForSetup(schema, env, { envFile, appName })` — for an app's other processes; see below.
- `checks.postgres({ host, port, user, password, database })` — signs in and runs `SELECT 1` with a time limit inside the database (`statement_timeout`) and a stop signal.
- `envFile` — `readEnv`, `setValue`, `setValues`, `writeEnv`, `quote`, `unquote`: read and written the way dotenv reads them (a password with `#` survives).

## Setup mode

`serve()` first runs `prepare()` on the env file: when that was all that was missing (generated or derivable values), it restarts at once without asking anyone. Otherwise it answers on the app's own port:

| route | |
|---|---|
| `GET /setup` | the setup page (self-contained: no outside scripts or fonts) |
| `GET /setup/status` | `{ mode: 'setup', core: [names], problems: [{ name, reason }], features }` |
| `POST /setup/unlock` `{ code }` | the fields to ask |
| `POST /setup/check` `{ code, values }` | live checks (the database login) |
| `POST /setup/save` `{ code, values }` | checks again, writes, restarts |
| anything else | `503 { error: 'SETUP_REQUIRED' }` |

The same routes work under a prefix (`/api/setup` behind a proxy that strips `/api`).

- **The setup code** is written to `codeFile` (default `SETUP_CODE` beside the env file, 0600) and **never printed**: the log names the file, a person reads it on the server. It survives restarts until setup is done, then it is deleted. Five wrong codes lock the page for a minute.
- **Only the asked fields are accepted** — no other names, no line breaks — so the page cannot be used to inject `NODE_OPTIONS` or anything else.
- **Nothing is saved until it works**: every check whose settings were given must pass.
- Saving writes the values into `envFile`, runs `prepare()`, and when nothing core is missing copies the changed settings into each `alsoWrite` file (the long-lived copy a deploy keeps), deletes the code and calls `onDone` — by default `process.exit(75)`, which systemd's `Restart=always` / `on-failure` restarts into the normal app.

## The app's other processes

An auth service or scheduler needs the same core settings but does not serve
the page. `waitForSetup()` makes it wait instead of crash-looping: it watches
the env file and exits 75 once every core setting is there. Its watch timer is
deliberately not `unref()`ed — it is what keeps the waiting process alive.

```js
if (setup.waitForSetup(schema, process.env, { envFile: file, appName: 'auth' })) return;
```

## With @xeplr/base-apis

`createApp(port, name, { setup: { schema, envFile, ... } })` does all of this:
core missing → setup mode instead of the app; otherwise the app runs, a
feature with missing settings is logged off, and `GET /setup/status` is served
(before the auth gate). `checkEnv(required, { setup: schema })` returns
`{ setupMode: true }` instead of exiting. Apps that do not pass `setup` keep the
old behaviour.

## Test

`npm test` — real files in a temp directory, real HTTP to a real setup server,
and a real Postgres sign-in: `PG_HOST`, `PG_PORT`, `PG_USER`, `PG_PASSWORD`
(defaults `localhost`, `5432`, `$USER`, any password on a trust login).
