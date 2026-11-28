// FILL IN WHAT CAN BE WORKED OUT, so an env file asks a person only for what
// only a person knows.
//
//   prepare(envFile, schema, opts) → { filled, changed, needed }
//
// Every value is written INTO the file, once, and only where it is empty: a
// value already set is never touched (that is also how someone who wants a
// different one says so), and what the app runs with is always readable in
// the file. The file is written 0600.
//
//   generated   made once and kept (generate: 'hex' 32 random bytes,
//               'password' 20 typeable characters, or a function). With
//               `note: { file, text(value, values) }` the value goes to a
//               file beside the env file (0600) instead of anywhere printed:
//               a deploy's output ends up in CI logs. An existing note is
//               rewritten from the current values (so the sign-in name given
//               later appears in it); a deleted one is not brought back.
//   derived     derive(values, ctx) once every `from` is set; ctx is
//               { dir (the env file's folder), storage (opts.storage) }.
//               Returns the value, or null to leave it. `correct(value,
//               values)` may fix a set value known to be wrong (returns the
//               fix or null). `clears` are emptied after ALL derivations, so
//               two settings encrypted from one password both see it.
//
// Nothing here prints a value. `filled` names what was written, never what.

var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var envFile = require('./envFile');
var schemaLib = require('./schema');

function hex() { return crypto.randomBytes(32).toString('hex'); }

/** A password a person can type: 20 characters, no lookalikes. */
function password(length) {
  var alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  var n = length || 20;
  var out = '';
  while (out.length < n) {
    var bytes = crypto.randomBytes(n * 2);
    for (var i = 0; i < bytes.length && out.length < n; i++) {
      if (bytes[i] < 232) out += alphabet[bytes[i] % alphabet.length];   // 232 = 4 × 58: no bias
    }
  }
  return out;
}

function generate(s, values) {
  if (typeof s.generate === 'function') return s.generate(values);
  if (s.generate === 'hex') return hex();
  if (s.generate === 'password') return password();
  throw new Error('setup: ' + s.name + ' has generate ' + JSON.stringify(s.generate) + " ('hex', 'password' or a function)");
}

function writeNote(dir, s, values) {
  var file = path.join(dir, s.note.file);
  fs.writeFileSync(file, s.note.text(values[s.name], values), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

async function prepare(file, schema, opts) {
  schema = schemaLib.normalize(schema);
  opts = opts || {};
  var env = envFile.readEnv(file);
  var v = env.values;
  var dir = path.dirname(path.resolve(file));
  var before = Object.assign({}, v);
  var filled = [];
  var clears = [];
  var notes = [];
  var fresh = [];

  function set(name, value, why) {
    envFile.setValue(env, name, value);
    filled.push(name + (why ? ' (' + why + ')' : ''));
  }

  schema.settings.forEach(function(s) {
    if (s.kind !== 'generated') return;
    if (s.note) notes.push(s);
    if (schemaLib.isSet(v[s.name])) return;
    set(s.name, generate(s, v), s.note ? 'generated — see ' + path.join(dir, s.note.file) : 'generated');
    if (s.note) fresh.push(s.name);
  });

  var ctx = { dir: dir, storage: !!opts.storage };
  for (var i = 0; i < schema.settings.length; i++) {
    var s = schema.settings[i];
    if (s.kind !== 'derived') continue;
    if (schemaLib.isSet(v[s.name])) {
      if (typeof s.correct === 'function') {
        var fixed = s.correct(v[s.name], v);
        if (fixed != null && fixed !== v[s.name]) set(s.name, fixed, 'corrected');
      }
      continue;
    }
    if (!s.from.every(function(n) { return schemaLib.isSet(v[n]); })) continue;
    var value = await s.derive(v, ctx);
    if (value == null) continue;
    var why = schemaLib.problem(s, value);
    if (why) throw new Error('setup: derived ' + why);
    set(s.name, value, 'from ' + (s.from.length ? s.from.join(', ') : 'nothing asked'));
    (s.clears || []).forEach(function(n) { if (clears.indexOf(n) === -1) clears.push(n); });
  }
  clears.forEach(function(n) { if (schemaLib.isSet(v[n])) set(n, '', 'emptied: kept only until it was used'); });

  envFile.writeEnv(file, env);

  // Notes last: they are written from the values as they now stand.
  notes.forEach(function(s) {
    var exists = fs.existsSync(path.join(dir, s.note.file));
    if (fresh.indexOf(s.name) !== -1 || exists) writeNote(dir, s, v);
  });

  var changed = {};
  Object.keys(v).forEach(function(k) { if (before[k] !== v[k]) changed[k] = v[k]; });
  return { filled: filled, changed: changed, needed: schemaLib.missing(schema, v, { required: opts.required }) };
}

module.exports = { prepare: prepare, password: password, hex: hex };
