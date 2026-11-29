// THE SETTINGS SCREEN of a running app: see the settings after setup, change
// them, and restart into them — the same schema, the same file, the same
// checks as the setup page.
//
//   settingsRouter({ schema, envFile, alsoWrite, env, onChange(change, req), who, onRestart,
//                    restartDelayMs, restartSeconds, prepareOptions, log })
//     → handler(req, res, next)       mount it BEHIND the app's sign-in gate
//
//   GET  <mount>          { groups, settings, restartSeconds, restarting }
//   POST <mount>/check    { values } → { problems, results }   nothing written
//   POST <mount>          { values } → checks, writes, audits, answers, restarts
//
// THE LIBRARY DOES NOT DECIDE WHO MAY. It holds no users and no database: the
// app mounts this behind its gate and its own permission (Super Admin only,
// in BI), and supplies `onChange({ who, at, names }, req)` to keep the audit row —
// setting NAMES only, never a value. A change whose audit cannot be written
// is not saved (the file is put back).
//
// WHAT IS SHOWN. Every schema setting: label, help, group (core or its
// feature), set or not, and its value — except secrets, which say only
// whether they are set (no value, no hash, no length). A setting the screen
// will not change says why (`editable: false, why`):
//   generated          made once and kept — a new ENCRYPTION_KEY would make
//                      every stored login unreadable (`locked` gives the
//                      setting's own reason)
//   derived, with from worked out from other settings — change those
//   `locked: 'reason'` any setting the app says is not for this screen
//
// WHAT A SAVE ACCEPTS. Only names of editable schema settings; no line
// breaks; the same `problem()` checks as setup (absolute paths, validate());
// never a blank database name, storage root, or core setting; a secret left
// empty is kept as it is. Changing what a derived setting is worked out from
// (the database server of an encrypted login) works it out again — and needs
// every one of its inputs, so a login stored encrypted needs its password
// given again. Every live check touching a changed setting must pass (the
// database login is signed in to). Then the env file is written atomically
// (0600), prepare() works out the rest, and if the result is not a complete,
// usable set of core settings the file is put back and nothing has changed.
//
// RESTART. The answer goes first; `restartDelayMs` later `onRestart()` runs —
// by default the process exits 75, the code systemd's Restart= restarts on,
// as setup mode does. The app's other processes (an auth service, a
// scheduler) restart themselves on the same change with restartOnChange().

var fs = require('fs');
var path = require('path');
var envFile = require('./envFile');
var schemaLib = require('./schema');
var checksLib = require('./checks');
var prepareLib = require('./prepare');

var RESTART_CODE = 75;
var MAX_BODY = 64 * 1024;
var GENERATED_WHY = 'Made once when the app was set up and kept: a new value would make what was stored with the old one unreadable.';

function isSet(v) { return schemaLib.isSet(v); }

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.end(JSON.stringify(body));
}

/** The JSON body — already parsed by the app (express.json) or read here. */
function bodyOf(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return Promise.resolve(req.body);
  return new Promise(function(resolve, reject) {
    var size = 0;
    var chunks = [];
    req.on('data', function(c) {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', function() {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (err) { reject(Object.assign(new Error('not JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

/** 'check' for …/check, else 'settings' — the handler answers wherever it is mounted (its own path). */
function routeOf(url) {
  var p = String(url || '/').split('?')[0].replace(/\/+$/, '');
  return /\/check$/.test(p) ? 'check' : 'settings';
}

/** Why this setting is not changed on this screen, or null. */
function lockedWhy(schema, s) {
  if (s.locked) return typeof s.locked === 'string' ? s.locked : GENERATED_WHY;
  if (s.kind === 'generated') return GENERATED_WHY;
  if (s.kind === 'derived' && s.from.length) {
    return 'Worked out from ' + s.from.map(function(n) { return (schema.byName[n] || {}).label || n; }).join(', ') + ' — change those instead.';
  }
  return null;
}

function settingsRouter(opts) {
  opts = opts || {};
  if (!opts.envFile) throw new Error('setup.settingsRouter: envFile is required');
  if (typeof opts.onChange !== 'function') throw new Error('setup.settingsRouter: onChange({ who, at, names }) is required — every change is audited');
  var schema = schemaLib.normalize(opts.schema);
  var file = path.resolve(opts.envFile);
  var alsoWrite = (opts.alsoWrite || []).filter(function(f) { return f && path.resolve(f) !== file; });
  var bootEnv = opts.env || process.env;
  var log = opts.log || console;
  var onRestart = opts.onRestart || function() { process.exit(RESTART_CODE); };
  var restartDelayMs = opts.restartDelayMs == null ? 500 : opts.restartDelayMs;
  var restartSeconds = opts.restartSeconds || 15;
  var who = opts.who || function(req) { var u = req.user || {}; return u.email || u.id || null; };
  var busy = false;
  var restarting = false;

  // The settings the app will run with after a restart: the boot env (what a
  // service manager set) overlaid by the file as it is now.
  function current() { return Object.assign({}, bootEnv, envFile.readEnv(file).values); }

  function view() {
    var env = current();
    var m = schemaLib.missing(schema, env);
    var st = schemaLib.status(schema, env);
    var settings = schema.settings.map(function(s) {
      var why = lockedWhy(schema, s);
      var out = {
        name: s.name,
        label: s.label || s.name,
        help: s.help || '',
        group: s.feature || 'core',
        kind: s.kind,
        secret: !!s.secret,
        optional: !!s.optional,
        where: s.where || null,
        set: isSet(env[s.name]),
        editable: !why,
        why: why,
        problem: m.reasons[s.name] || null
      };
      if (!s.secret) out.value = isSet(env[s.name]) ? String(env[s.name]) : '';
      if (s.kind === 'derived' && s.from.length) out.from = s.from.slice();
      if (s.input) out.feeds = schema.settings.filter(function(d) { return d.kind === 'derived' && (d.from.concat(d.uses || [])).indexOf(s.name) !== -1; }).map(function(d) { return d.name; });
      return out;
    });
    var groups = [{ key: 'core', label: 'Core', on: m.core.length === 0, needs: m.core.map(function(n) { var need = { name: n, label: (schema.byName[n] || {}).label || n }; if (m.reasons[n]) need.reason = m.reasons[n]; return need; }) }];
    Object.keys(st.features).forEach(function(f) {
      var x = st.features[f];
      var g = { key: f, label: x.label, help: x.help, on: x.on, off: x.off, needs: x.needs };
      if (x.switch) { var sw = schema.features[f].switch; g.switch = { name: sw.name, on: sw.on, off: sw.off }; }
      groups.push(g);
    });
    return { groups: groups, settings: settings, restartSeconds: restartSeconds, restarting: restarting };
  }

  /** The changes asked for, checked as setup checks them. → { values, blanks, problems, merged } */
  function accepted(body) {
    var env = current();
    var given = (body && body.values) || {};
    if (typeof given !== 'object' || Array.isArray(given)) throw Object.assign(new Error('values must be an object of setting names'), { status: 400 });
    var problems = [];
    var values = {};
    Object.keys(given).forEach(function(name) {
      var s = schema.byName[name];
      if (!s) { problems.push(name + ' is not a setting of this app'); return; }
      var why = lockedWhy(schema, s);
      if (why) { problems.push((s.label || name) + ' cannot be changed here: ' + why); return; }
      var raw = given[name] == null ? '' : String(given[name]);
      if (/[\r\n]/.test(raw)) { problems.push(name + ' cannot hold a line break'); return; }
      raw = raw.trim();
      if (s.secret && !raw) return;                       // left empty: kept as it is
      if (raw === (isSet(env[name]) ? String(env[name]) : '')) return;   // unchanged
      if (!raw && (s.where || (!s.optional && !s.feature && !s.input))) {
        problems.push((s.label || name) + ' cannot be left empty' + (s.where === 'database' ? ' (a database name is never guessed)' : ''));
        return;
      }
      values[name] = raw;
    });
    var merged = Object.assign({}, env, values);
    Object.keys(values).forEach(function(name) {
      var why = schemaLib.problem(schema.byName[name], values[name], merged);
      if (why) problems.push(why);
    });
    // Switching a feature back on needs its settings in the same change: the
    // screen shows them once the switch is on, and they are filled in first.
    Object.keys(schema.features).forEach(function(f) {
      var sw = schema.features[f].switch;
      if (!sw || !(sw.name in values) || values[sw.name] === sw.off) return;
      var needs = schemaLib.missing(schema, merged).features[f] || [];
      if (!needs.length) return;
      problems.push('To turn ' + (schema.features[f].label || f) + ' on, fill in ' + needs.map(function(n) { return (schema.byName[n] || {}).label || n; }).join(', ') + ' too');
    });
    // What is worked out from a changed setting is worked out again — from
    // every one of its inputs, so each must be there (a password kept only
    // until it was encrypted is asked again).
    var blanks = {};
    var changed = Object.keys(values);
    var said = {};
    function labelOf(n) { return (schema.byName[n] || {}).label || n; }
    schema.settings.forEach(function(d) {
      if (d.kind !== 'derived' || !d.from.length) return;
      var inputs = d.from.concat(d.uses || []);
      var touched = changed.filter(function(n) { return inputs.indexOf(n) !== -1; });
      if (!touched.length) return;
      blanks[d.name] = '';
      var lacking = d.from.filter(function(n) { return !isSet(merged[n]); });
      if (!lacking.length) return;
      // Five connections encrypted from one login say it once.
      var key = touched.join() + '|' + lacking.join();
      if (said[key]) return;
      said[key] = true;
      problems.push('To change ' + touched.map(labelOf).join(', ') + ', give ' + lacking.map(labelOf).join(', ') + ' again too: ' +
        (d.label || d.name) + ' is worked out from them');
    });
    return { values: values, blanks: blanks, problems: problems, merged: merged };
  }

  function abortOnClose(res) {
    var ac = new AbortController();
    res.on('close', function() { if (!res.writableFinished) ac.abort(); });
    return ac.signal;
  }

  function restore(text) {
    if (text === null) { try { fs.unlinkSync(file); } catch (err) { /* none */ } return; }
    envFile.writeEnv(file, envFile.parse(text));
  }

  async function save(req, res, a) {
    var beforeText = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    var before = envFile.readEnv(file).values;
    envFile.setValues(file, Object.assign({}, a.blanks, a.values));
    try {
      await (opts.prepare || prepareLib.prepare)(file, schema, opts.prepareOptions || {});
      var afterEnv = Object.assign({}, bootEnv, envFile.readEnv(file).values);
      var still = schemaLib.missing(schema, afterEnv).core;
      var bad = (await schemaLib.verify(schema, afterEnv)).filter(function(b) { return !b.feature; });
      if (still.length || bad.length) {
        restore(beforeText);
        return send(res, 400, { error: 'NOT_COMPLETE', problems: still.map(function(n) { return ((schema.byName[n] || {}).label || n) + ' would be missing'; }).concat(bad.map(function(b) { return b.reason; })) });
      }
    } catch (err) {
      restore(beforeText);
      throw err;
    }
    var after = envFile.readEnv(file).values;
    var changed = {};
    Object.keys(after).forEach(function(k) { if (before[k] !== after[k]) changed[k] = after[k]; });
    var names = Object.keys(changed).sort();
    try {
      await opts.onChange({ who: who(req), at: new Date().toISOString(), names: names }, req);
    } catch (err) {
      restore(beforeText);
      log.error('[settings] not saved — the change could not be recorded: ' + err.message);
      return send(res, 500, { error: 'NOT_AUDITED', message: 'Not saved: the change could not be recorded (' + err.message + ').' });
    }
    alsoWrite.forEach(function(f) { if (fs.existsSync(f)) envFile.setValues(f, changed); });
    restarting = true;
    log.log('[settings] ' + names.length + ' setting(s) changed (' + names.join(', ') + ') by ' + (who(req) || 'unknown') + '; restarting');
    res.on('finish', function() { setTimeout(onRestart, restartDelayMs).unref(); });
    return send(res, 200, { ok: true, changed: names, restartSeconds: restartSeconds,
      message: 'Saved. The app restarts to apply it — about ' + restartSeconds + ' seconds.' });
  }

  async function handle(req, res) {
    var route = routeOf(req.url);
    if (req.method === 'GET' && route === 'settings') return send(res, 200, view());
    if (req.method !== 'POST') return send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    if (restarting) return send(res, 409, { error: 'RESTARTING', message: 'The app is restarting with the last change — try again in a moment.' });
    if (busy) return send(res, 409, { error: 'BUSY', message: 'Another change is being saved.' });
    var body = await bodyOf(req);
    busy = true;
    try {
      var a = accepted(body);
      if (route === 'check') {
        var results = a.problems.length ? [] : await checksLib.runChecks(schema.checks, a.merged, Object.keys(a.values), { signal: abortOnClose(res) });
        return send(res, 200, { problems: a.problems, results: results });
      }
      if (a.problems.length) return send(res, 400, { error: 'NOT_ACCEPTED', problems: a.problems });
      if (!Object.keys(a.values).length) return send(res, 400, { error: 'NOTHING_CHANGED', problems: ['Nothing was changed.'] });
      var checked = await checksLib.runChecks(schema.checks, a.merged, Object.keys(a.values), { signal: abortOnClose(res) });
      var failed = checked.filter(function(r) { return !r.ok; });
      if (failed.length) return send(res, 400, { error: 'CHECK_FAILED', results: checked, problems: failed.map(function(r) { return r.label + ': ' + r.error; }) });
      return await save(req, res, a);
    } finally {
      busy = false;
    }
  }

  return function settingsHandler(req, res, next) {
    handle(req, res).catch(function(err) {
      if (res.headersSent) return;
      if (err.status) return send(res, err.status, { error: 'BAD_REQUEST', message: err.message });
      if (typeof next === 'function') return next(err);
      send(res, 500, { error: 'SETTINGS_ERROR', message: err.message });
    });
  };
}

/**
 * THE APP'S OTHER PROCESSES restart on a settings change too: watch the env
 * file and, when a schema setting in it is no longer what it was when this
 * process started, call onChange (default: exit 75, so the service manager
 * starts it again with the new values). Names only are logged. The watch
 * does not keep the process alive. → { stop() }
 */
function restartOnChange(opts) {
  opts = opts || {};
  if (!opts.envFile) throw new Error('setup.restartOnChange: envFile is required');
  var schema = schemaLib.normalize(opts.schema);
  var file = path.resolve(opts.envFile);
  var log = opts.log || console;
  var name = opts.appName || 'app';
  var onChange = opts.onChange || function() { process.exit(RESTART_CODE); };
  function snapshot() {
    var v = envFile.readEnv(file).values;
    var out = {};
    schema.settings.forEach(function(s) { out[s.name] = v[s.name] == null ? '' : v[s.name]; });
    return out;
  }
  var start = snapshot();
  var fired = false;
  function look() {
    if (fired) return;
    var now = snapshot();
    var names = Object.keys(now).filter(function(n) { return now[n] !== start[n]; });
    if (!names.length) return;
    fired = true;
    fs.unwatchFile(file, look);
    log.log('[' + name + '] settings changed (' + names.join(', ') + '); restarting to apply them');
    onChange(names);
  }
  fs.watchFile(file, { interval: opts.intervalMs || 2000, persistent: false }, look);
  return { stop: function() { fs.unwatchFile(file, look); }, check: look };
}

module.exports = { settingsRouter: settingsRouter, restartOnChange: restartOnChange, routeOf: routeOf };
