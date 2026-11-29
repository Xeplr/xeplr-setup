// AN ENV FILE, READ AND WRITTEN THE WAY dotenv READS IT.
//
// Lines are kept as they are (comments, order, blank lines); a value is
// replaced on its own line or appended. Read differently from dotenv, a
// password holding `#` would be saved as one thing and read back as another.

var fs = require('fs');
var path = require('path');
var crypto = require('crypto');

/**
 * One value as dotenv reads it. Quoted ('…', "…" or `…`): what is between the
 * quotes, verbatim. Unquoted: up to a `#`, which starts a comment, trimmed.
 */
function unquote(raw) {
  var v = String(raw).trim();
  var q = /^(['"`])([\s\S]*?)\1(\s+#.*|\s*)$/.exec(v);
  if (q) return q[2];
  var hash = v.indexOf('#');
  return (hash === -1 ? v : v.slice(0, hash)).trim();
}

/** A value written so that dotenv reads back exactly it. Refuses line breaks. */
function quote(value) {
  var v = value == null ? '' : String(value);
  if (/[\r\n]/.test(v)) throw new Error('a setting cannot hold a line break');
  if (/^[A-Za-z0-9_\-.:/@+=,%~]*$/.test(v)) return v;
  if (v.indexOf("'") === -1) return "'" + v + "'";
  if (v.indexOf('`') === -1) return '`' + v + '`';
  throw new Error('a setting cannot hold both \' and ` characters');
}

/** The text as lines, with KEY=value read from them (the last one wins, as dotenv does). */
function parse(text) {
  var lines = String(text).split('\n');
  var values = {};
  lines.forEach(function(line) {
    var m = /^([A-Za-z0-9_]+)=(.*)$/.exec(line);
    if (m) values[m[1]] = unquote(m[2]);
  });
  return { lines: lines, values: values };
}

/** The file as { lines, values }; a missing file is an empty one. */
function readEnv(file) {
  if (!fs.existsSync(file)) return { lines: [], values: {} };
  return parse(fs.readFileSync(file, 'utf8'));
}

/** Set KEY on its own line — replacing the existing (last) one, or appending. */
function setValue(env, key, value) {
  if (!/^[A-Za-z0-9_]+$/.test(key)) throw new Error('not a setting name: ' + key);
  var line = key + '=' + quote(value);
  var re = new RegExp('^' + key + '=');
  for (var i = env.lines.length - 1; i >= 0; i--) {
    if (re.test(env.lines[i])) { env.lines[i] = line; env.values[key] = String(value == null ? '' : value); return; }
  }
  if (env.lines.length && env.lines[env.lines.length - 1] === '') env.lines.splice(env.lines.length - 1, 0, line);
  else env.lines.push(line);
  env.values[key] = String(value == null ? '' : value);
}

/**
 * Write the file, readable by its owner only (0600) — it holds secrets.
 * ATOMICALLY: a temp file beside it, flushed, then renamed over it, so a
 * process starting at that moment (or a crash half-way) reads the old file or
 * the new one, never half of one. A symlinked file is written where it points.
 */
function writeEnv(file, env) {
  var target = file;
  try { target = fs.realpathSync(file); } catch (err) { /* not there yet */ }
  var tmp = path.join(path.dirname(target), '.' + path.basename(target) + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp');
  var fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, env.lines.join('\n'));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, target);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (e) { /* gone */ }
    throw err;
  }
}

/** Set several values in a file, keeping everything else in it. */
function setValues(file, values) {
  var env = readEnv(file);
  Object.keys(values).forEach(function(k) { setValue(env, k, values[k]); });
  writeEnv(file, env);
  return env;
}

module.exports = { unquote: unquote, quote: quote, parse: parse, readEnv: readEnv, setValue: setValue, writeEnv: writeEnv, setValues: setValues };
