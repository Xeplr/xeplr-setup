// The schema, the env file and prepare(): real files in a temp directory.
var test = require('node:test');
var assert = require('node:assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var setup = require('..');
var envFile = require('../lib/envFile');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'xeplr-setup-')); }
function mode(f) { return fs.statSync(f).mode & 0o777; }

var about = {
  SECRET_KEY: { kind: 'generated', generate: 'hex', secret: true },
  ADMIN_PASSWORD: { kind: 'generated', generate: 'password', secret: true,
    note: { file: 'FIRST_LOGIN', label: 'First sign-in', text: function(pw, v) { return 'User: ' + (v.ADMIN_EMAIL || '(ADMIN_EMAIL)') + '\nPassword: ' + pw + '\n'; } } },
  DB_HOST: { input: true, label: 'Database host' },
  DB_PORT: { input: true, optional: true },
  DB_USER: { input: true },
  DB_PASSWORD: { input: true, secret: true },
  DB_LOGIN: { kind: 'derived', from: ['DB_HOST', 'DB_USER', 'DB_PASSWORD'], uses: ['DB_PORT'], clears: ['DB_PASSWORD'],
    derive: async function(v) { return Buffer.from(v.DB_USER + ':' + v.DB_PASSWORD + '@' + v.DB_HOST).toString('base64'); } },
  DB_LOGIN_TWO: { kind: 'derived', from: ['DB_HOST', 'DB_USER', 'DB_PASSWORD'], clears: ['DB_PASSWORD'],
    derive: async function(v) { return 'two:' + v.DB_PASSWORD.length; } },
  DB_NAME: { where: 'database', label: 'Database name' },
  LINK: { kind: 'derived', from: ['DOMAIN'], derive: function(v) { return 'https://' + v.DOMAIN + '/activate'; },
    correct: function(val) { return /\/old$/.test(val) ? val.replace(/\/old$/, '/activate') : null; } },
  ROLE: { kind: 'derived', from: [], derive: function() { return 'Viewer'; } },
  DATA_DIR: { kind: 'derived', where: 'path', from: [], derive: function(v, ctx) {
    if (!ctx.storage) return null; var p = path.join(ctx.dir, 'data'); fs.mkdirSync(p, { recursive: true }); return p; } },
  ADMIN_EMAIL: { validate: function(v) { return /@example\.com$/.test(v) ? 'still the example address' : null; } },
  ML_MAX: { validate: function(v) { return /^\d+$/.test(v) ? null : 'a whole number of MB'; } }
};
var lists = {
  core: ['SECRET_KEY', 'ADMIN_PASSWORD', 'DB_LOGIN', 'DB_LOGIN_TWO', 'DB_NAME', 'LINK', 'ROLE', 'DATA_DIR', 'ADMIN_EMAIL'],
  automl: ['ML_MAX', 'ML_TOTAL'],
  mail: ['ADMIN_EMAIL']
};
function schema() { return setup.fromRequired(lists, about, { features: { automl: { label: 'AutoML', help: 'Model runs' } } }); }

test('env file: values round-trip the way dotenv reads them', function() {
  var dir = tmp();
  var f = path.join(dir, 'x.env');
  fs.writeFileSync(f, '# comment\nA=1\nB= spaced # note\nA=2\n\n');
  var env = envFile.readEnv(f);
  assert.strictEqual(env.values.A, '2');
  assert.strictEqual(env.values.B, 'spaced');
  ['p#ss word', "it's", 'plain', '', "a'b`"].forEach(function(v, i) {
    if (v === "a'b`") { assert.throws(function() { envFile.quote(v); }, /both/); return; }
    envFile.setValues(f, { ['K' + i]: v });
    assert.strictEqual(envFile.readEnv(f).values['K' + i], v);
  });
  envFile.setValues(f, { Q: 'say "hi" #1' });
  assert.strictEqual(envFile.readEnv(f).values.Q, 'say "hi" #1');
  envFile.setValues(f, { Z: "x'y #" });
  assert.strictEqual(envFile.readEnv(f).values.Z, "x'y #");
  assert.match(fs.readFileSync(f, 'utf8'), /^# comment\nA=1\n/);
  assert.strictEqual(mode(f), 0o600);
  assert.throws(function() { envFile.quote('a\nb'); }, /line break/);
  assert.throws(function() { envFile.setValue(envFile.parse(''), 'bad name', 'x'); }, /not a setting name/);
  assert.deepStrictEqual(envFile.readEnv(path.join(dir, 'none.env')).values, {});
  var appended = envFile.parse('A=1');
  envFile.setValue(appended, 'B', '2');
  assert.deepStrictEqual(appended.lines, ['A=1', 'B=2']);
});

test('schema: refuses what would quietly misbehave', function() {
  assert.throws(function() { setup.normalize(null); }, /settings/);
  assert.throws(function() { setup.normalize({ settings: [{}] }); }, /needs a name/);
  assert.throws(function() { setup.normalize({ settings: [{ name: 'A', kind: 'asked' }, { name: 'A', kind: 'asked' }] }); }, /twice/);
  assert.throws(function() { setup.normalize({ settings: [{ name: 'A', kind: 'made' }] }); }, /kind/);
  assert.throws(function() { setup.normalize({ settings: [{ name: 'A', kind: 'generated', generate: 'hex', where: 'path' }] }); }, /cannot be generated/);
  assert.throws(function() { setup.normalize({ settings: [{ name: 'A', kind: 'derived', where: 'database', from: [], derive: function() {} }] }); }, /database name/);
  assert.throws(function() { setup.normalize({ settings: [{ name: 'A', kind: 'derived' }] }); }, /derive/);
  assert.throws(function() { setup.normalize({ settings: [{ name: 'A', kind: 'generated' }] }); }, /needs generate/);
  var s = schema();
  assert.strictEqual(setup.normalize(s), s);
  // A name both core and a feature's is core.
  assert.strictEqual(s.byName.ADMIN_EMAIL.feature, undefined);
  assert.strictEqual(s.byName.ML_MAX.feature, 'automl');
  assert.strictEqual(s.byName.ML_TOTAL.label, 'ML_TOTAL');
  assert.ok(s.byName.DB_HOST && s.byName.DB_HOST.input);
});

test('missing(): core through inputs, features apart, bad values count', function() {
  var s = schema();
  var m = setup.missing(s, {}, { required: ['EXTRA', 'SECRET_KEY'] });
  // Strict: generated and derivable values count until prepare() wrote them.
  assert.deepStrictEqual(m.core.sort(), ['ADMIN_EMAIL', 'ADMIN_PASSWORD', 'DATA_DIR', 'DB_HOST', 'DB_NAME', 'DB_PASSWORD', 'DB_USER', 'DOMAIN', 'EXTRA', 'ROLE', 'SECRET_KEY'].sort());
  assert.deepStrictEqual(m.features, { automl: ['ML_MAX', 'ML_TOTAL'] });
  // Derived values present: their inputs are not asked; a placeholder address is.
  var m2 = setup.missing(s, { SECRET_KEY: 'k', ADMIN_PASSWORD: 'p', ROLE: 'Viewer', DB_LOGIN: 'x', DB_LOGIN_TWO: 'y', DB_NAME: 'n', LINK: 'l', ADMIN_EMAIL: 'a@example.com', DATA_DIR: 'relative/dir', ML_MAX: 'lots', ML_TOTAL: '9' });
  assert.deepStrictEqual(m2.core.sort(), ['ADMIN_EMAIL', 'DATA_DIR']);
  assert.deepStrictEqual(m2.features, { automl: ['ML_MAX'] });
  assert.match(setup.normalize(s) && require('../lib/schema').problem(s.byName.DATA_DIR, 'rel'), /absolute/);
  assert.strictEqual(require('../lib/schema').problem(s.byName.DATA_DIR, 'C:\\data'), null);
  var st = setup.status(s, { ML_MAX: '1', ML_TOTAL: '2' });
  assert.strictEqual(st.mode, 'setup');
  assert.deepStrictEqual(st.features.automl, { on: true, label: 'AutoML', help: 'Model runs', needs: [] });
  var off = setup.status(s, {}).features.automl;
  assert.strictEqual(off.on, false);
  assert.deepStrictEqual(off.needs.map(function(n) { return n.name; }), ['ML_MAX', 'ML_TOTAL']);
  // fields(): the optional port comes with the login, never a secret's value.
  var f = setup.fields(s, { DB_PORT: '5432', DB_PASSWORD: 'hidden', DB_USER: '' });
  var names = f.map(function(x) { return x.name; });
  assert.strictEqual(names.indexOf('SECRET_KEY'), -1, 'a generated value is never asked');
  assert.ok(names.indexOf('DB_PORT') !== -1 && names.indexOf('DB_PASSWORD') !== -1);
  assert.strictEqual(f.filter(function(x) { return x.name === 'DB_PORT'; })[0].value, '5432');
  assert.strictEqual(f.filter(function(x) { return x.name === 'DB_PASSWORD'; })[0].value, '');
});

test('prepare(): generates once, derives, clears after all, never overwrites', async function() {
  var dir = tmp();
  var f = path.join(dir, 'production.env');
  fs.writeFileSync(f, 'DB_HOST=db.local\nDB_USER=app\nDB_PASSWORD=\'p#1 x\'\nDOMAIN=\nLINK=https://bi.x/old\nDB_NAME=kept\n');
  var r = await setup.prepare(f, schema(), {});
  var v = envFile.readEnv(f).values;
  assert.strictEqual(v.SECRET_KEY.length, 64);
  assert.strictEqual(v.ADMIN_PASSWORD.length, 20);
  assert.strictEqual(Buffer.from(v.DB_LOGIN, 'base64').toString(), 'app:p#1 x@db.local');
  assert.strictEqual(v.DB_LOGIN_TWO, 'two:5', 'the second derivation saw the password too');
  assert.strictEqual(v.DB_PASSWORD, '', 'plain password emptied');
  assert.strictEqual(v.LINK, 'https://bi.x/activate', 'a known-wrong value corrected');
  assert.strictEqual(v.ROLE, 'Viewer');
  assert.strictEqual(v.DATA_DIR, undefined, 'storage only when asked');
  assert.strictEqual(v.DB_NAME, 'kept');
  assert.strictEqual(mode(f), 0o600);
  var note = path.join(dir, 'FIRST_LOGIN');
  assert.strictEqual(mode(note), 0o600);
  assert.match(fs.readFileSync(note, 'utf8'), /\(ADMIN_EMAIL\)/);
  assert.ok(r.filled.some(function(x) { return /^ADMIN_PASSWORD \(generated — see /.test(x); }));
  assert.ok(!r.filled.join(' ').includes(v.ADMIN_PASSWORD), 'no value in what is reported');
  assert.ok(r.changed.SECRET_KEY && r.changed.DB_PASSWORD === '');
  assert.deepStrictEqual(r.needed.core.sort(), ['ADMIN_EMAIL', 'DATA_DIR'], 'a path not derived here is asked');

  // Second run: nothing regenerated; the note picks up the email given since.
  envFile.setValues(f, { ADMIN_EMAIL: 'me@co.com', DOMAIN: 'bi.co.com' });
  var keep = envFile.readEnv(f).values;
  var r2 = await setup.prepare(f, schema(), { storage: true });
  var v2 = envFile.readEnv(f).values;
  assert.strictEqual(v2.SECRET_KEY, keep.SECRET_KEY);
  assert.strictEqual(v2.ADMIN_PASSWORD, keep.ADMIN_PASSWORD);
  assert.strictEqual(v2.DB_LOGIN, keep.DB_LOGIN);
  assert.strictEqual(v2.DATA_DIR, path.join(dir, 'data'));
  assert.ok(fs.existsSync(v2.DATA_DIR));
  assert.match(fs.readFileSync(note, 'utf8'), /User: me@co\.com/);
  assert.deepStrictEqual(r2.needed.core, []);
  // A deleted note is not brought back.
  fs.unlinkSync(note);
  await setup.prepare(f, schema(), {});
  assert.ok(!fs.existsSync(note));
});

test('prepare(): generators and a derived value that breaks its own rule', async function() {
  var dir = tmp();
  var f = path.join(dir, 'a.env');
  var pw = setup.password(40);
  assert.strictEqual(pw.length, 40);
  assert.ok(/^[A-HJ-NP-Za-km-z2-9]+$/.test(pw));
  await setup.prepare(f, { settings: [{ name: 'FN', kind: 'generated', generate: function() { return 'made'; } }] });
  assert.strictEqual(envFile.readEnv(f).values.FN, 'made');
  await assert.rejects(setup.prepare(f, { settings: [{ name: 'X', kind: 'generated', generate: 'nope' }] }), /generate/);
  await assert.rejects(setup.prepare(f, { settings: [{ name: 'P', kind: 'derived', where: 'path', from: [], derive: function() { return 'rel'; } }] }), /absolute/);
});

test('a wrong value turns its feature off with a reason; verify() for async checks', async function() {
  var s = setup.fromRequired({ core: ['A'], flow: ['FLOW_DB', 'FLOW_ON'], ml: ['MAX', 'TOTAL'] }, {
    FLOW_ON: { optional: true, validate: function(v) { return v === 'true' || v === 'false' ? null : 'must be true or false'; } },
    MAX: { validate: function(v, env) { return Number(v) > Number(env.TOTAL) ? 'more than TOTAL: one run could never start' : null; } },
    A: { secret: true, verify: async function(v) { if (v === 'boom') throw new Error('unreadable'); return v === 'bad' ? 'cannot be decrypted with this key' : null; } }
  });
  var env = { A: 'x', FLOW_DB: 'db', MAX: '900', TOTAL: '500' };
  var m = setup.missing(s, env);
  assert.deepStrictEqual(m.features, { ml: ['MAX'] });
  assert.match(m.reasons.MAX, /more than TOTAL/);
  assert.deepStrictEqual(setup.missing(s, Object.assign({}, env, { MAX: '100' })).features, {}, 'unset optional switch: fine');
  var typo = setup.missing(s, Object.assign({}, env, { MAX: '100', FLOW_ON: 'yse' }));
  assert.deepStrictEqual(typo.features, { flow: ['FLOW_ON'] });
  var st = setup.status(s, Object.assign({}, env, { FLOW_ON: 'yse' }));
  assert.deepStrictEqual(st.features.flow.needs, [{ name: 'FLOW_ON', label: 'FLOW_ON', reason: 'FLOW_ON: must be true or false' }]);
  assert.ok(!JSON.stringify(st).includes('yse'), 'the reason never quotes the value');
  assert.deepStrictEqual(await setup.verify(s, env), []);
  assert.deepStrictEqual(await setup.verify(s, { A: 'bad' }), [{ name: 'A', feature: null, reason: 'A: cannot be decrypted with this key' }]);
  assert.deepStrictEqual((await setup.verify(s, { A: 'boom' }))[0].reason, 'A: unreadable');
  // An input set wrongly says why too.
  var d = setup.fromRequired({ core: ['URL'] }, { HOST: { input: true, validate: function() { return 'not a host'; } },
    URL: { kind: 'derived', from: ['HOST'], derive: function() { return 'u'; } } });
  assert.strictEqual(setup.missing(d, { HOST: 'h' }).reasons.HOST, 'HOST: not a host');
});
