// THE SETTINGS SCHEMA: every setting an app needs, and how each one gets a value.
//
//   { name, kind, secret, label, help, feature, where, from, optional,
//     generate, derive, validate, note, clears }
//
//   kind 'generated'  made here once (generate: 'hex' | 'password' | fn) and
//                     then kept — a new ENCRYPTION_KEY would make every
//                     encrypted login unreadable.
//   kind 'derived'    worked out from other settings (`from`, all of them
//                     needed) by `derive(values, ctx)`; `clears` names inputs
//                     emptied once every derived value is written (a plain
//                     password is kept only until it is encrypted).
//   kind 'asked'      only a person knows it. `input: true` for one that only
//                     feeds derived settings (DB_HOST): asked while what it
//                     feeds is missing, never on its own. `optional: true` for an input
//                     that is shown with the settings it feeds but may stay as
//                     it is (a port with its usual value already in the file).
//
//   feature           the app runs without it; that feature is off and
//                     reported (status()). No feature: core — without it the
//                     app cannot start and serves the setup page instead.
//   where             'database' (a database name) or 'path' (a storage
//                     root). Never generated, never derived by a guess: where
//                     data lives is asked (or derived beside the env file only
//                     when the caller says so). A 'path' must be absolute.
//
// The list comes from the `requiredEnv` lists the packages already export
// (fromRequired), so a library's new requirement shows up here unasked; the
// app adds labels, kinds and features over them.

var KINDS = ['generated', 'derived', 'asked'];

function isSet(v) { return v !== undefined && v !== null && String(v) !== ''; }

/**
 * Check and index a schema. Throws on what would quietly misbehave: an
 * unknown kind, a duplicate name, a database name or storage root that is
 * generated, a derived setting that names no inputs.
 */
function normalize(schema) {
  if (schema && schema._normalized) return schema;
  if (!schema || !Array.isArray(schema.settings)) throw new Error('setup schema: { settings: [...] } is required');
  var byName = {};
  schema.settings.forEach(function(s) {
    if (!s || !s.name) throw new Error('setup schema: every setting needs a name');
    if (byName[s.name]) throw new Error('setup schema: ' + s.name + ' is listed twice');
    if (KINDS.indexOf(s.kind) === -1) throw new Error('setup schema: ' + s.name + ' has kind ' + JSON.stringify(s.kind) + ' (one of ' + KINDS.join(', ') + ')');
    if (s.where && s.kind === 'generated') throw new Error('setup schema: ' + s.name + ' says where data lives and cannot be generated');
    if (s.where === 'database' && s.kind !== 'asked') throw new Error('setup schema: ' + s.name + ' is a database name — it is asked, never ' + s.kind);
    if (s.kind === 'derived' && (typeof s.derive !== 'function' || !Array.isArray(s.from))) throw new Error('setup schema: ' + s.name + ' is derived — it needs from: [...] and derive()');
    if (s.kind === 'generated' && !s.generate) throw new Error('setup schema: ' + s.name + ' is generated — it needs generate');
    byName[s.name] = s;
  });
  return { settings: schema.settings, features: schema.features || {}, checks: schema.checks || [], byName: byName, _normalized: true };
}

/**
 * A schema from the names an app requires. `lists` is { core: [...names],
 * <feature>: [...names] }; `about` gives each name its kind, label, help and
 * the rest (a name with nothing said about it is a core, asked setting
 * labelled by its name). Settings that only feed others (DB_HOST) are listed
 * in `about` with `input: true` and become part of the schema too.
 */
function fromRequired(lists, about, extra) {
  about = about || {};
  var seen = {};
  var settings = [];
  function add(name, feature) {
    if (seen[name]) { if (!feature) seen[name].feature = undefined; return; }
    var s = Object.assign({ name: name, kind: 'asked', label: name }, about[name] || {});
    if (feature) s.feature = feature; else delete s.feature;
    seen[name] = s;
    settings.push(s);
  }
  // Core first: a name both core and a feature's is core.
  (lists.core || []).forEach(function(n) { add(n, null); });
  Object.keys(lists).forEach(function(f) { if (f !== 'core') lists[f].forEach(function(n) { add(n, f); }); });
  Object.keys(about).forEach(function(n) { if (about[n].input && !seen[n]) add(n, about[n].feature || null); });
  return normalize(Object.assign({ settings: settings }, extra || {}));
}

/** Why a value cannot be used, or null. A 'path' must be absolute. */
function problem(s, value) {
  if (!isSet(value)) return null;
  if (s.where === 'path' && !/^\//.test(String(value)) && !/^[A-Za-z]:[\\/]/.test(String(value))) {
    return s.name + ' must be an absolute path (a relative one depends on where the process was started)';
  }
  if (typeof s.validate === 'function') {
    var why = s.validate(String(value));
    if (why) return s.name + ': ' + why;
  }
  return null;
}

/** Is this setting usable as it stands in env? */
function usable(s, env) { return isSet(env[s.name]) && !problem(s, env[s.name]); }

/**
 * What a person still has to supply: { core: [names], features: { f: [names] } }.
 * A generated setting is never missing (prepare() makes it). A derived one is
 * missing only through its inputs: the inputs not yet given are listed. A set
 * value that fails its check (a relative path, a placeholder address) counts as
 * missing. `required` adds names the schema does not know — core, asked.
 */
function missing(schema, env, opts) {
  schema = normalize(schema);
  env = env || {};
  opts = opts || {};
  var core = [];
  var features = {};
  function need(name, feature) {
    var list = feature ? (features[feature] = features[feature] || []) : core;
    if (list.indexOf(name) === -1) list.push(name);
  }
  schema.settings.forEach(function(s) {
    // An input (DB_HOST) is needed only through what it feeds — below.
    if (s.input || (s.kind === 'asked' && s.optional)) return;
    if (usable(s, env)) return;
    if (s.kind === 'generated') return;
    if (s.kind === 'derived') {
      if (isSet(env[s.name])) { need(s.name, s.feature); return; }   // set but refused
      s.from.forEach(function(n) {
        var input = schema.byName[n];
        if (input ? !usable(input, env) : !isSet(env[n])) need(n, s.feature);
      });
      return;
    }
    need(s.name, s.feature);
  });
  (opts.required || []).forEach(function(n) {
    if (!schema.byName[n] && !isSet(env[n])) need(n, null);
  });
  // A feature's input that core also needs is core's.
  Object.keys(features).forEach(function(f) {
    features[f] = features[f].filter(function(n) { return core.indexOf(n) === -1; });
    if (!features[f].length) delete features[f];
  });
  return { core: core, features: features };
}

/** One setting as a form field: never a secret's value. */
function field(schema, name, env) {
  var s = schema.byName[name] || { name: name, label: name, kind: 'asked' };
  return {
    name: name,
    label: s.label || name,
    help: s.help || '',
    secret: !!s.secret,
    optional: !!s.optional,
    where: s.where || null,
    value: s.secret ? '' : (env[name] || '')
  };
}

/**
 * The fields the setup page asks: every missing core name, plus the optional
 * inputs that feed the same derived settings (shown with their current value,
 * so a port or user name can be corrected while the login is typed).
 */
function fields(schema, env) {
  schema = normalize(schema);
  var names = missing(schema, env).core.slice();
  schema.settings.forEach(function(s) {
    if (s.kind !== 'derived' || usable(s, env)) return;
    if (!s.from.some(function(n) { return names.indexOf(n) !== -1; })) return;
    (s.uses || []).concat(s.from).forEach(function(n) { if (names.indexOf(n) === -1) names.push(n); });
  });
  return names.map(function(n) { return field(schema, n, env); });
}

/**
 * Which features are off and what each needs — names and labels, never values.
 *   { mode: 'running', features: { automl: { on: false, label, needs: [{ name, label }] } } }
 */
function status(schema, env) {
  schema = normalize(schema);
  var m = missing(schema, env);
  var out = {};
  var names = Object.keys(schema.features);
  schema.settings.forEach(function(s) { if (s.feature && names.indexOf(s.feature) === -1) names.push(s.feature); });
  names.forEach(function(f) {
    var about = schema.features[f] || {};
    var needs = m.features[f] || [];
    out[f] = {
      on: needs.length === 0,
      label: about.label || f,
      help: about.help || '',
      needs: needs.map(function(n) { var s = schema.byName[n] || {}; return { name: n, label: s.label || n }; })
    };
  });
  return { mode: m.core.length ? 'setup' : 'running', features: out };
}

module.exports = { normalize: normalize, fromRequired: fromRequired, missing: missing, fields: fields, status: status, problem: problem, isSet: isSet };
