// The settings screen over real HTTP, a real env file in a temp directory, and
// a real Postgres login check (PG_HOST/PG_PORT/PG_USER/PG_PASSWORD; local
// defaults).
var test = require('node:test');
var assert = require('node:assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var http = require('http');
var setup = require('..');
var envFile = require('../lib/envFile');

var PG = {
  host: process.env.PG_HOST || 'localhost',
  port: process.env.PG_PORT || '5432',
  user: process.env.PG_USER || process.env.USER,
  password: process.env.PG_PASSWORD || 'any'   // a trust login takes any password
};
var SECRETS = ['k3y-0f-th1s-1nstall-aaaaaaaaaaaaaaaa', 'pw-of-the-mail-server-zz', 'the-db-password-qq'];

function schema(withFlow) {
  var lists = { core: ['ENCRYPTION_KEY', 'DB_LOGIN', 'DB_NAME', 'DATA_DIR', 'LINK', 'SMTP_PASS'], automl: ['ML_MAX'], sql: ['SQL_ON'] };
  if (withFlow) lists.flow = ['FLOW_DB', 'FLOW_ON'];
  return setup.fromRequired(lists, {
    FLOW_DB: { where: 'database', label: 'Flow database' },
    FLOW_ON: { optional: true, label: 'Flow on/off', validate: function(v) { return v === 'true' || v === 'false' ? null : 'must be true or false'; } },
    ENCRYPTION_KEY: { kind: 'generated', generate: 'hex', secret: true, label: 'Encryption key',
      locked: 'Encrypts the stored logins: a new key would make every one of them unreadable.' },
    DB_HOST: { input: true, label: 'Database server' },
    DB_PORT: { input: true, optional: true, label: 'Database port' },
    DB_USER: { input: true, label: 'Database user' },
    DB_PASSWORD: { input: true, secret: true, label: 'Database password' },
    DB_LOGIN: { kind: 'derived', secret: true, from: ['DB_HOST', 'DB_USER', 'DB_PASSWORD'], uses: ['DB_PORT'], clears: ['DB_PASSWORD'], label: 'Database login',
      derive: function(v) { return Buffer.from(v.DB_USER + '@' + v.DB_HOST + ':' + v.DB_PASSWORD).toString('base64'); } },
    DB_NAME: { where: 'database', label: 'Database name' },
    DATA_DIR: { where: 'path', label: 'Data folder' },
    SERVER_NAME: { input: true, label: 'Domain' },
    LINK: { kind: 'derived', from: ['SERVER_NAME'], derive: function(v) { return 'https://' + v.SERVER_NAME + '/go'; } },
    SMTP_PASS: { secret: true, label: 'Mail password' },
    ML_MAX: { label: 'Memory (MB)', validate: function(v) { return /^\d+$/.test(v) ? null : 'a whole number of MB'; } },
    SQL_ON: { optional: true, label: 'SQL editor on/off', validate: function(v) { return v === 'true' || v === 'false' ? null : 'must be true or false'; } }
  }, {
    features: Object.assign({ automl: { label: 'AutoML' }, sql: { label: 'SQL editor' } }, withFlow ? { flow: { label: 'Flows', switch: 'FLOW_ON' } } : {}),
    checks: [setup.checks.postgres()]
  });
}

function start(t, extra) {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xeplr-settings-'));
  var shared = fs.mkdtempSync(path.join(os.tmpdir(), 'xeplr-settings-shared-'));
  var file = path.join(dir, 'production.env');
  var sharedFile = path.join(shared, 'production.env');
  var text = '# kept\nENCRYPTION_KEY=' + SECRETS[0] + '\nDB_HOST=' + PG.host + '\nDB_PORT=' + PG.port + '\nDB_USER=' + PG.user + '\nDB_PASSWORD=\n' +
    'DB_LOGIN=' + Buffer.from('x').toString('base64') + '\nDB_NAME=app_db\nDATA_DIR=/srv/app/data\nSERVER_NAME=app.example.org\nLINK=https://app.example.org/go\n' +
    'SMTP_PASS=' + SECRETS[1] + '\nOTHER=1\n';
  fs.writeFileSync(file, text);
  fs.writeFileSync(sharedFile, text);
  var audits = [];
  var restarts = [];
  var handler = setup.settingsRouter(Object.assign({
    schema: schema(), envFile: file, alsoWrite: [sharedFile], env: {}, restartDelayMs: 10, restartSeconds: 12,
    log: { log: function() {}, error: function() {} },
    onChange: function(c, req) { assert.strictEqual(req.user.email, 'admin@example.org'); audits.push(c); },
    onRestart: function() { restarts.push(Date.now()); }
  }, extra || {}));
  var server = http.createServer(function(req, res) {
    req.user = { email: 'admin@example.org' };
    if (req.url.indexOf('/app-settings') !== 0) { res.statusCode = 404; return res.end(); }
    req.url = req.url.slice('/app-settings'.length) || '/';
    handler(req, res);
  });
  return new Promise(function(r) { server.listen(0, '127.0.0.1', r); }).then(function() {
    t.after(function() { return new Promise(function(r) { server.close(r); }); });
    return { file: file, sharedFile: sharedFile, audits: audits, restarts: restarts, base: 'http://127.0.0.1:' + server.address().port + '/app-settings' };
  });
}

function call(base, p, body) {
  return fetch(base + p, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    .then(function(r) { return r.text().then(function(t) { return { status: r.status, text: t, body: JSON.parse(t) }; }); });
}

function noSecret(text) {
  SECRETS.forEach(function(s) { assert.ok(text.indexOf(s) === -1, 'a secret is in a response'); });
}

test('GET: every setting, grouped, secrets only set or not', async function(t) {
  var h = await start(t);
  var r = await call(h.base, '');
  assert.strictEqual(r.status, 200);
  noSecret(r.text);
  var by = {};
  r.body.settings.forEach(function(s) { by[s.name] = s; });
  assert.deepStrictEqual(by.ENCRYPTION_KEY, { name: 'ENCRYPTION_KEY', label: 'Encryption key', help: '', group: 'core', kind: 'generated', secret: true, optional: false, where: null,
    set: true, editable: false, why: 'Encrypts the stored logins: a new key would make every one of them unreadable.', problem: null });
  assert.strictEqual(by.SMTP_PASS.set, true);
  assert.ok(!('value' in by.SMTP_PASS) && !('value' in by.DB_LOGIN) && !('value' in by.DB_PASSWORD));
  assert.strictEqual(by.DB_PASSWORD.set, false);
  assert.deepStrictEqual(by.DB_PASSWORD.feeds, ['DB_LOGIN']);
  assert.strictEqual(by.DB_NAME.value, 'app_db');
  assert.strictEqual(by.LINK.editable, false);
  assert.match(by.LINK.why, /Worked out from Domain/);
  assert.strictEqual(by.ML_MAX.group, 'automl');
  assert.strictEqual(by.ML_MAX.set, false);
  assert.ok(!by.OTHER, 'a name the schema does not know is not shown');
  var groups = r.body.groups.map(function(g) { return g.key + ':' + g.on; });
  assert.deepStrictEqual(groups, ['core:true', 'automl:false', 'sql:true']);
  assert.strictEqual(r.body.groups[1].needs[0].name, 'ML_MAX');
  assert.strictEqual(r.body.restartSeconds, 12);
});

test('wrong values are refused with reasons, and nothing is written', async function(t) {
  var h = await start(t);
  var before = fs.readFileSync(h.file, 'utf8');
  var r = await call(h.base, '', { values: {
    DATA_DIR: 'relative/data', DB_NAME: '', ML_MAX: 'lots', SQL_ON: 'yes', ENCRYPTION_KEY: 'new', LINK: 'x', OTHER: '2', SERVER_NAME: 'a\nB=1'
  } });
  assert.strictEqual(r.status, 400);
  noSecret(r.text);
  var p = r.body.problems.join(' | ');
  assert.match(p, /DATA_DIR must be an absolute path/);
  assert.match(p, /Database name cannot be left empty \(a database name is never guessed\)/);
  assert.match(p, /ML_MAX: a whole number of MB/);
  assert.match(p, /SQL_ON: must be true or false/);
  assert.match(p, /Encryption key cannot be changed here: Encrypts the stored logins/);
  assert.match(p, /LINK cannot be changed here: Worked out from Domain/);
  assert.match(p, /OTHER is not a setting of this app/);
  assert.match(p, /SERVER_NAME cannot hold a line break/);
  assert.doesNotMatch(p, /relative\/data|lots/, 'reasons never quote values');
  assert.strictEqual(fs.readFileSync(h.file, 'utf8'), before);
  assert.strictEqual(h.audits.length, 0);
  assert.strictEqual(h.restarts.length, 0);

  var none = await call(h.base, '', { values: { DB_NAME: 'app_db', SMTP_PASS: '' } });
  assert.strictEqual(none.status, 400);
  assert.strictEqual(none.body.error, 'NOTHING_CHANGED', 'unchanged values and an empty secret are no change');
});

test('changing the database server needs its password again, and the login is signed in to live', async function(t) {
  var h = await start(t);
  var r = await call(h.base, '', { values: { DB_HOST: '127.0.0.1' } });
  assert.strictEqual(r.status, 400);
  assert.deepStrictEqual(r.body.problems, ['To change Database server, give Database password again too: Database login is worked out from them']);

  var bad = await call(h.base, '', { values: { DB_HOST: '127.0.0.1', DB_PORT: '1', DB_PASSWORD: SECRETS[2] } });
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(bad.body.error, 'CHECK_FAILED');
  assert.match(bad.body.problems[0], /^Database login: could not sign in to 127\.0\.0\.1/);
  noSecret(bad.text);

  var checked = await call(h.base, '/check', { values: { DB_HOST: '127.0.0.1', DB_PASSWORD: PG.password } });
  assert.strictEqual(checked.status, 200);
  assert.deepStrictEqual(checked.body.results.map(function(x) { return x.ok; }), [true]);
  assert.strictEqual(h.audits.length, 0, '/check writes nothing');

  var ok = await call(h.base, '', { values: { DB_HOST: '127.0.0.1', DB_PASSWORD: PG.password } });
  assert.strictEqual(ok.status, 200, ok.text);
  var v = envFile.readEnv(h.file).values;
  assert.strictEqual(v.DB_HOST, '127.0.0.1');
  assert.strictEqual(v.DB_PASSWORD, '', 'the plain password is cleared once encrypted again');
  assert.strictEqual(Buffer.from(v.DB_LOGIN, 'base64').toString(), PG.user + '@127.0.0.1:' + PG.password);
  assert.deepStrictEqual(ok.body.changed, ['DB_HOST', 'DB_LOGIN']);
});

test('a save: written atomically 0600 with its long-lived copy, audited by name, answered, then restarted', async function(t) {
  var h = await start(t);
  var r = await call(h.base, '', { values: { SERVER_NAME: 'bi.example.org', ML_MAX: '512', SMTP_PASS: 'a-new-mail-pass-yy', DB_NAME: 'app_db' } });
  assert.strictEqual(r.status, 200, r.text);
  assert.deepStrictEqual(r.body.changed, ['LINK', 'ML_MAX', 'SERVER_NAME', 'SMTP_PASS']);
  assert.match(r.body.message, /about 12 seconds/);
  assert.ok(r.text.indexOf('a-new-mail-pass-yy') === -1);
  var v = envFile.readEnv(h.file).values;
  assert.strictEqual(v.LINK, 'https://bi.example.org/go', 'what is worked out from a changed setting is worked out again');
  assert.strictEqual(v.SMTP_PASS, 'a-new-mail-pass-yy');
  assert.strictEqual(v.OTHER, '1');
  assert.ok(fs.readFileSync(h.file, 'utf8').indexOf('# kept') === 0, 'comments and order kept');
  assert.strictEqual(fs.statSync(h.file).mode & 0o777, 0o600);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(h.file)), ['production.env'], 'no temp file left');
  assert.strictEqual(envFile.readEnv(h.sharedFile).values.SERVER_NAME, 'bi.example.org');
  assert.strictEqual(h.audits.length, 1);
  assert.strictEqual(h.audits[0].who, 'admin@example.org');
  assert.deepStrictEqual(h.audits[0].names, ['LINK', 'ML_MAX', 'SERVER_NAME', 'SMTP_PASS']);
  assert.ok(JSON.stringify(h.audits).indexOf('a-new-mail-pass-yy') === -1, 'the audit holds names, never values');
  await new Promise(function(res) { setTimeout(res, 100); });
  assert.strictEqual(h.restarts.length, 1, 'restarted after the answer');
  var again = await call(h.base, '', { values: { ML_MAX: '600' } });
  assert.strictEqual(again.status, 409);
  var after = await call(h.base, '');
  assert.strictEqual(after.body.restarting, true);
  assert.strictEqual(after.body.groups[1].on, true, 'AutoML is on with its setting');
});

test('an audit that cannot be written: not saved, the file put back', async function(t) {
  var h = await start(t, { onChange: function() { throw new Error('audit table missing'); } });
  var before = fs.readFileSync(h.file, 'utf8');
  var r = await call(h.base, '', { values: { ML_MAX: '512' } });
  assert.strictEqual(r.status, 500);
  assert.strictEqual(r.body.error, 'NOT_AUDITED');
  assert.strictEqual(fs.readFileSync(h.file, 'utf8'), before);
  assert.strictEqual(envFile.readEnv(h.sharedFile).values.ML_MAX, undefined);
  await new Promise(function(res) { setTimeout(res, 50); });
  assert.strictEqual(h.restarts.length, 0);
});

test('a feature switched off by choice: shown with its switch, needs nothing, and switching it on asks for its settings', async function(t) {
  var s = await start(t, { schema: schema(true) });
  envFile.setValues(s.file, { FLOW_ON: 'false' });
  var g = await call(s.base, '');
  var flow = g.body.groups.find(function(x) { return x.key === 'flow'; });
  assert.deepStrictEqual([flow.on, flow.off, flow.needs, flow.switch], [false, 'choice', [], { name: 'FLOW_ON', on: 'true', off: 'false' }]);
  assert.ok(g.body.settings.some(function(x) { return x.name === 'FLOW_DB' && x.group === 'flow' && x.editable; }), 'its settings are listed to fill in');
  // On without its database: refused, naming it; nothing written.
  var r = await call(s.base, '/check', { values: { FLOW_ON: 'true' } });
  assert.deepStrictEqual(r.body.problems, ['To turn Flows on, fill in Flow database too']);
  r = await call(s.base, '', { values: { FLOW_ON: 'true' } });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(envFile.readEnv(s.file).values.FLOW_ON, 'false');
  // With it: saved, and on.
  r = await call(s.base, '', { values: { FLOW_ON: 'true', FLOW_DB: 'app_flow' } });
  assert.strictEqual(r.status, 200, r.text);
  assert.deepStrictEqual(r.body.changed, ['FLOW_DB', 'FLOW_ON']);
  var st = setup.status(schema(true), envFile.readEnv(s.file).values).features.flow;
  assert.deepStrictEqual([st.on, st.off, st.switch], [true, undefined, 'FLOW_ON']);
});

test('status(): unset switch = on (needs its settings); a set-wrong switch is a reason, not a choice', function() {
  var base = { ENCRYPTION_KEY: 'k', DB_LOGIN: 'x', DB_NAME: 'a', DATA_DIR: '/d', LINK: 'l', SMTP_PASS: 'p' };
  var st = setup.status(schema(true), base).features.flow;
  assert.deepStrictEqual([st.on, st.off, st.needs.map(function(n) { return n.name; })], [false, 'needs', ['FLOW_DB']]);
  st = setup.status(schema(true), Object.assign({ FLOW_ON: 'nope' }, base)).features.flow;
  assert.strictEqual(st.off, 'needs');
  assert.ok(st.needs.some(function(n) { return n.name === 'FLOW_ON' && n.reason; }));
  assert.deepStrictEqual(setup.chosenOff(schema(true), Object.assign({ FLOW_ON: 'false' }, base)), ['flow']);
  assert.throws(function() { setup.fromRequired({ core: [] }, {}, { features: { f: { switch: {} } } }); }, /switch with no name/);
});

test('settingsRouter refuses to be built without an audit', function() {
  assert.throws(function() { setup.settingsRouter({ schema: schema(), envFile: '/tmp/x.env' }); }, /onChange/);
});

test('restartOnChange: another process restarts when a schema setting changes in the file', async function() {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xeplr-settings-watch-'));
  var file = path.join(dir, 'production.env');
  fs.writeFileSync(file, 'ML_MAX=1\nOTHER=1\n');
  var fired = [];
  var w = setup.restartOnChange({ envFile: file, schema: schema(), intervalMs: 20, log: { log: function() {} }, onChange: function(n) { fired.push(n); } });
  envFile.setValues(file, { OTHER: '2' });
  w.check();
  assert.deepStrictEqual(fired, [], 'a name outside the schema is not a reason');
  envFile.setValues(file, { ML_MAX: '2' });
  for (var i = 0; i < 50 && !fired.length; i++) await new Promise(function(r) { setTimeout(r, 20); });
  w.stop();
  assert.deepStrictEqual(fired, [['ML_MAX']]);
});
