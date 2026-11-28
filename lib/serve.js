// SETUP MODE: what a server does when core settings are missing, instead of
// refusing to start.
//
//   serve({ port, envFile, schema, codeFile, alsoWrite, appName, onDone, prepare, log })
//     → Promise<{ server, code: { file }, close() }>
//
// It answers on the app's own port:
//   GET  /setup          the one setup page
//   GET  /setup/status   { mode: 'setup', core: [names], features } — names only
//   POST /setup/unlock   { code }          → the fields to ask
//   POST /setup/check    { code, values }  → the live checks (database login)
//   POST /setup/save     { code, values }  → checks, writes the env file, restarts
//   anything else        503 SETUP_REQUIRED "being set up — open /setup"
//
// THE SETUP CODE is what stops anyone who reaches the port first from
// configuring the server. It is written to `codeFile` (0600, beside the env
// file by default) and never printed: the deploy log names the file, the
// person reads it on the server. Kept across restarts until setup is done,
// then deleted. Five wrong codes lock the page for a minute.
//
// Saving: only the fields the page asked are accepted (no other names, no line
// breaks); every live check must pass; the values go into envFile (0600),
// prepare() then works out the rest (encrypts the login, builds links), and if
// nothing core is missing any more the same changes are copied into each of
// `alsoWrite` (the long-lived copy of the env file) and onDone() runs — by
// default the process exits 75 so its service manager starts it again, now
// as the normal app.

var fs = require('fs');
var path = require('path');
var http = require('http');
var crypto = require('crypto');
var envFile = require('./envFile');
var schemaLib = require('./schema');
var checksLib = require('./checks');
var prepareLib = require('./prepare');
var page = require('./page');

var RESTART_CODE = 75;   // EX_TEMPFAIL: "try again" — systemd's Restart=on-failure and =always both restart on it
var MAX_BODY = 64 * 1024;
var MAX_TRIES = 5;
var LOCK_MS = 60 * 1000;

function newCode() {
  var alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  var b = crypto.randomBytes(16);
  var s = '';
  for (var i = 0; i < 16; i++) s += alphabet[b[i] % alphabet.length] + (i % 4 === 3 && i < 15 ? '-' : '');
  return s;
}

/** The code in codeFile, made (0600) when there is none. */
function ensureCode(file) {
  if (fs.existsSync(file)) {
    var kept = fs.readFileSync(file, 'utf8').trim();
    if (kept) return kept;
  }
  var code = newCode();
  fs.writeFileSync(file, code + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return code;
}

function sameCode(given, code) {
  var a = Buffer.from(String(given || '').trim().toUpperCase());
  var b = Buffer.from(code);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function send(res, status, body, type) {
  var text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': type || 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer'
  });
  res.end(text);
}

function readBody(req) {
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

/** The path without a mount prefix: /api/setup/unlock and /setup/unlock are both 'unlock'. */
function routeOf(url) {
  var p = String(url || '/').split('?')[0].replace(/\/+$/, '');
  var m = /(?:^|\/)setup(?:\/([a-z]+))?$/.exec(p);
  if (!m) return null;
  return m[1] || 'page';
}

function serve(opts) {
  opts = opts || {};
  if (!opts.envFile) throw new Error('setup.serve: envFile is required');
  if (opts.port == null || opts.port === '') throw new Error('setup.serve: port is required');
  var schema = schemaLib.normalize(opts.schema);
  var file = path.resolve(opts.envFile);
  var codeFile = path.resolve(opts.codeFile || path.join(path.dirname(file), 'SETUP_CODE'));
  var log = opts.log || console;
  var appName = opts.appName || 'app';
  var alsoWrite = (opts.alsoWrite || []).filter(function(f) { return f && path.resolve(f) !== file; });
  var onDone = opts.onDone || function() { process.exit(RESTART_CODE); };
  var code = ensureCode(codeFile);
  var tries = 0;
  var lockedUntil = 0;
  var done = false;
  var title = opts.title || appName;

  // Values found set but unusable by a check that could not run here (an
  // encrypted login this key cannot read): treated as unset, so the page asks
  // again for what they are made from, and saving replaces them.
  var invalid = {};
  (opts.invalid || []).forEach(function(x) { var n = typeof x === 'string' ? x : x.name; invalid[n] = (x && x.reason) || (n + ' cannot be used'); });

  // The values the process was started with, overlaid by the file as it is
  // now, without the invalid ones.
  function current() {
    var env = Object.assign({}, process.env, envFile.readEnv(file).values);
    Object.keys(invalid).forEach(function(n) { delete env[n]; });
    return env;
  }

  function unlocked(body, res) {
    if (done) { send(res, 409, { error: 'SETUP_DONE', message: 'Already set up — the server is restarting.' }); return false; }
    if (Date.now() < lockedUntil) { send(res, 429, { error: 'LOCKED', message: 'Too many wrong codes. Try again in a minute.' }); return false; }
    if (!sameCode(body && body.code, code)) {
      tries++;
      if (tries >= MAX_TRIES) { tries = 0; lockedUntil = Date.now() + LOCK_MS; }
      send(res, 403, { error: 'BAD_CODE', message: 'That is not the setup code. It is in ' + codeFile + ' on the server.' });
      return false;
    }
    tries = 0;
    return true;
  }

  /** The submitted values, only for the fields asked. Throws naming the problem. */
  function accepted(body) {
    var env = current();
    var asked = schemaLib.fields(schema, env, invalid);
    var given = (body && body.values) || {};
    Object.keys(given).forEach(function(k) {
      if (!asked.some(function(f) { return f.name === k; })) throw Object.assign(new Error(k + ' is not asked here'), { status: 400 });
    });
    var values = {};
    var problems = [];
    asked.forEach(function(f) {
      var raw = given[f.name];
      if (raw === undefined || raw === null) raw = f.secret ? '' : f.value;
      raw = String(raw);
      if (/[\r\n]/.test(raw)) { problems.push(f.name + ' cannot hold a line break'); return; }
      raw = raw.trim();
      if (!raw && !f.optional) { problems.push(f.label + ' is needed'); return; }
      var why = schemaLib.problem(schema.byName[f.name] || { name: f.name }, raw, env);
      if (why) { problems.push(why); return; }
      if (raw || !f.optional) values[f.name] = raw;
    });
    return { values: values, problems: problems, merged: Object.assign(env, values) };
  }

  function abortOnClose(req, res) {
    var ac = new AbortController();
    res.on('close', function() { if (!res.writableFinished) ac.abort(); });
    return ac.signal;
  }

  async function handle(req, res) {
    var route = routeOf(req.url);
    if (req.method === 'GET' && route === 'page') return send(res, 200, page.html({ title: title }), 'text/html; charset=utf-8');
    if (req.method === 'GET' && route === 'status') {
      var st = schemaLib.status(schema, current());
      var mm = schemaLib.missing(schema, current());
      var problems = Object.keys(mm.reasons).map(function(n) { return { name: n, reason: mm.reasons[n] }; })
        .concat(Object.keys(invalid).map(function(n) { return { name: n, reason: invalid[n] }; }));
      return send(res, 200, { mode: done ? 'restarting' : 'setup', core: mm.core, problems: problems, features: st.features });
    }
    if (req.method === 'POST' && (route === 'unlock' || route === 'check' || route === 'save')) {
      var body = await readBody(req);
      if (!unlocked(body, res)) return;
      if (route === 'unlock') {
        return send(res, 200, { title: title, fields: schemaLib.fields(schema, current(), invalid), checks: schema.checks.map(function(c) { return { name: c.name, label: c.label || c.name, settings: c.settings }; }) });
      }
      var a = accepted(body);
      if (route === 'check') {
        return send(res, 200, { results: await checksLib.runChecks(schema.checks, a.merged, Object.keys(a.values), { signal: abortOnClose(req, res) }) });
      }
      if (a.problems.length) return send(res, 400, { error: 'NOT_COMPLETE', problems: a.problems });
      var results = await checksLib.runChecks(schema.checks, a.merged, Object.keys(a.values), { signal: abortOnClose(req, res) });
      var failed = results.filter(function(r) { return !r.ok; });
      if (failed.length) return send(res, 400, { error: 'CHECK_FAILED', results: results, problems: failed.map(function(r) { return r.label + ': ' + r.error; }) });

      var before = envFile.readEnv(file).values;
      var blanks = {};
      Object.keys(invalid).forEach(function(n) { if (!(n in a.values)) blanks[n] = ''; });
      envFile.setValues(file, Object.assign(blanks, a.values));
      var prepared = await (opts.prepare || prepareLib.prepare)(file, schema, opts.prepareOptions || {});
      var after = envFile.readEnv(file).values;
      var still = schemaLib.missing(schema, Object.assign({}, process.env, after)).core;
      var stillBad = await schemaLib.verify(schema, Object.assign({}, process.env, after));
      stillBad.filter(function(b) { return !b.feature; }).forEach(function(b) { if (still.indexOf(b.name) === -1) still.push(b.name); });
      if (still.length) return send(res, 400, { error: 'NOT_COMPLETE', problems: still.map(function(n) { return (schema.byName[n] || {}).label || n; }).map(function(l) { return l + ' is still needed'; }) });

      var changed = {};
      Object.keys(after).forEach(function(k) { if (before[k] !== after[k]) changed[k] = after[k]; });
      alsoWrite.forEach(function(f) { if (fs.existsSync(f)) envFile.setValues(f, changed); });
      try { fs.unlinkSync(codeFile); } catch (err) { /* already gone */ }
      done = true;
      log.log('[' + appName + '] setup saved (' + Object.keys(changed).length + ' settings written to ' + file + (alsoWrite.length ? ' and ' + alsoWrite.join(', ') : '') + '); restarting');
      res.on('finish', function() { setTimeout(onDone, 200).unref(); });
      return send(res, 200, { ok: true, filled: prepared.filled.map(function(f) { return f.split(' ')[0]; }), notes: notesOf(schema, file), message: 'Saved. The server is restarting — this takes a few seconds.' });
    }
    res.setHeader('retry-after', '30');
    return send(res, 503, { error: 'SETUP_REQUIRED', message: 'This server is being set up — open /setup.' });
  }

  var server = http.createServer(function(req, res) {
    handle(req, res).catch(function(err) {
      if (!res.headersSent) send(res, err.status || 500, { error: err.status ? 'BAD_REQUEST' : 'SETUP_ERROR', message: err.message });
    });
  });

  // Work out what can be worked out before asking anything: a file that only
  // lacked generated or derived values needs no person at all.
  async function prepareFirst() {
    var before = envFile.readEnv(file).values;
    await (opts.prepare || prepareLib.prepare)(file, schema, opts.prepareOptions || {});
    var after = envFile.readEnv(file).values;
    var changed = {};
    Object.keys(after).forEach(function(k) { if (before[k] !== after[k]) changed[k] = after[k]; });
    alsoWrite.forEach(function(f) { if (fs.existsSync(f) && Object.keys(changed).length) envFile.setValues(f, changed); });
    return schemaLib.missing(schema, current()).core;
  }

  return prepareFirst().then(function(stillMissing) {
    if (!stillMissing.length && !Object.keys(invalid).length) {
      done = true;
      try { fs.unlinkSync(codeFile); } catch (err) { /* already gone */ }
      log.log('[' + appName + '] every core setting could be worked out (written to ' + file + '); restarting');
      setTimeout(onDone, 0).unref();
      return { server: null, setupMode: true, restarting: true, codeFile: codeFile, close: function() { return Promise.resolve(); } };
    }
    return listen();
  });

  function listen() { return new Promise(function(resolve, reject) {
    server.once('error', reject);
    server.listen(opts.port, opts.host, function() {
      server.removeListener('error', reject);
      var core = schemaLib.missing(schema, current()).core;
      log.log('[' + appName + '] SETUP MODE on port ' + server.address().port + ': ' + core.length + ' core setting(s) missing (' + core.join(', ') + ').');
      log.log('[' + appName + '] open /setup on this server; the setup code is in ' + codeFile);
      resolve({ server: server, setupMode: true, codeFile: codeFile, close: function() { return new Promise(function(r) { server.close(function() { r(); }); }); } });
    });
  }); }
}

/** Where the generated notes are (e.g. the first sign-in), for the done screen. */
function notesOf(schema, file) {
  var dir = path.dirname(file);
  return schema.settings.filter(function(s) { return s.note && fs.existsSync(path.join(dir, s.note.file)); })
    .map(function(s) { return { label: s.note.label || s.label || s.name, file: path.join(dir, s.note.file) }; });
}

/**
 * An Express/connect handler for GET /setup/status in a running app.
 * `opts.env`: the settings as the app found them at boot (default
 * process.env) — for an app that then switches features off in its own env,
 * so the status still says why.
 */
function statusHandler(schema, opts) {
  schema = schemaLib.normalize(schema);
  var env = (opts && opts.env) || null;
  return function(req, res) {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(schemaLib.status(schema, env || process.env)));
  };
}

module.exports = { serve: serve, statusHandler: statusHandler, ensureCode: ensureCode, routeOf: routeOf, RESTART_CODE: RESTART_CODE };
