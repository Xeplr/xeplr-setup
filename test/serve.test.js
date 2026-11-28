// Setup mode over real HTTP, a real env file in a temp directory, and a real
// Postgres login test (PG_HOST/PG_PORT/PG_USER/PG_PASSWORD; local defaults).
var test = require('node:test');
var assert = require('node:assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var setup = require('..');
var envFile = require('../lib/envFile');

var PG = {
  host: process.env.PG_HOST || 'localhost',
  port: process.env.PG_PORT || '5432',
  user: process.env.PG_USER || process.env.USER,
  password: process.env.PG_PASSWORD || 'any'   // a trust login takes any password
};

function schema() {
  return setup.fromRequired({ core: ['DB_LOGIN', 'DB_NAME', 'SECRET', 'DATA_DIR'], automl: ['ML_MAX'] }, {
    SECRET: { kind: 'generated', generate: 'hex', secret: true,
      note: { file: 'FIRST_LOGIN', label: 'First sign-in', text: function(v) { return 'secret ' + v.length + '\n'; } } },
    DB_HOST: { input: true, label: 'Database host' },
    DB_PORT: { input: true, optional: true },
    DB_USER: { input: true },
    DB_PASSWORD: { input: true, secret: true },
    DB_LOGIN: { kind: 'derived', from: ['DB_HOST', 'DB_USER', 'DB_PASSWORD'], uses: ['DB_PORT'], clears: ['DB_PASSWORD'],
      derive: function(v) { return Buffer.from(v.DB_USER + '@' + v.DB_HOST).toString('base64'); } },
    DB_NAME: { where: 'database', label: 'Database name' },
    DATA_DIR: { where: 'path', label: 'Data folder' }
  }, { checks: [setup.checks.postgres()] });
}

function start(t, extra) {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xeplr-setup-serve-'));
  var shared = fs.mkdtempSync(path.join(os.tmpdir(), 'xeplr-setup-shared-'));
  var file = path.join(dir, 'production.env');
  var sharedFile = path.join(shared, 'production.env');
  fs.writeFileSync(file, '# kept\nDB_PORT=' + PG.port + '\nDB_USER=\nOTHER=1\n');
  fs.writeFileSync(sharedFile, '# shared\nDB_PORT=' + PG.port + '\nXEPLR_AUTH_MIGRATIONS=/old/release\n');
  var restarted = { n: 0 };
  var logs = [];
  return setup.serve(Object.assign({
    port: 0, host: '127.0.0.1', envFile: file, schema: schema(), alsoWrite: [sharedFile], codeFile: path.join(shared, 'SETUP_CODE'),
    appName: 'test', title: 'Test <App>', log: { log: function(m) { logs.push(m); } },
    onDone: function() { restarted.n++; }
  }, extra || {})).then(function(s) {
    t.after(function() { return s.close(); });
    var base = 'http://127.0.0.1:' + s.server.address().port;
    return { s: s, dir: dir, file: file, sharedFile: sharedFile, base: base, restarted: restarted, logs: logs,
      code: fs.readFileSync(s.codeFile, 'utf8').trim() };
  });
}

function post(base, p, body) {
  return fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    .then(function(r) { return r.json().then(function(j) { return { status: r.status, body: j }; }); });
}

test('setup mode: the code file, the page, and 503 everywhere else', async function(t) {
  var h = await start(t);
  assert.strictEqual(fs.statSync(h.s.codeFile).mode & 0o777, 0o600);
  assert.match(h.code, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
  assert.ok(h.logs.join('\n').includes(h.s.codeFile), 'the log names the file');
  assert.ok(!h.logs.join('\n').includes(h.code), 'the log never holds the code');

  var page = await fetch(h.base + '/setup');
  assert.strictEqual(page.status, 200);
  var html = await page.text();
  assert.match(html, /Set up Test &lt;App&gt;/);
  assert.ok(!html.includes(h.code));
  // Behind nginx the same page is /api/setup.
  assert.strictEqual((await fetch(h.base + '/api/setup/')).status, 200);

  var other = await fetch(h.base + '/reports/1');
  assert.strictEqual(other.status, 503);
  assert.strictEqual((await other.json()).error, 'SETUP_REQUIRED');

  var st = await (await fetch(h.base + '/setup/status')).json();
  assert.strictEqual(st.mode, 'setup');
  assert.ok(st.core.indexOf('DB_HOST') !== -1 && st.core.indexOf('DB_NAME') !== -1);
  assert.strictEqual(st.features.automl.on, false);

  var bad = await post(h.base, '/setup/unlock', { code: 'NOPE' });
  assert.strictEqual(bad.status, 403);
  assert.match(bad.body.message, /SETUP_CODE/);
  assert.strictEqual((await post(h.base, '/setup/unlock', {})).status, 403);
  var junk = await fetch(h.base + '/setup/unlock', { method: 'POST', body: '{not json' });
  assert.strictEqual(junk.status, 400);
  var big = await fetch(h.base + '/setup/unlock', { method: 'POST', body: 'x'.repeat(70 * 1024) }).catch(function(e) { return { status: 'reset' }; });
  assert.ok(big.status === 413 || big.status === 'reset');

  var ok = await post(h.base, '/setup/unlock', { code: h.code.toLowerCase() });
  assert.strictEqual(ok.status, 200);
  var names = ok.body.fields.map(function(f) { return f.name; });
  assert.deepStrictEqual(names.sort(), ['DATA_DIR', 'DB_HOST', 'DB_NAME', 'DB_PASSWORD', 'DB_PORT', 'DB_USER'].sort());
  assert.strictEqual(ok.body.fields.filter(function(f) { return f.name === 'DB_PORT'; })[0].value, PG.port);
  assert.deepStrictEqual(ok.body.checks.map(function(c) { return c.name; }), ['database']);
});

test('five wrong codes lock the page', async function(t) {
  var h = await start(t);
  for (var i = 0; i < 5; i++) assert.strictEqual((await post(h.base, '/setup/unlock', { code: 'WRONG' })).status, 403);
  var locked = await post(h.base, '/setup/unlock', { code: h.code });
  assert.strictEqual(locked.status, 429);
});

test('the database is tested live, and nothing is saved until it works', async function(t) {
  var h = await start(t);
  var values = { DB_HOST: PG.host, DB_PORT: '1', DB_USER: PG.user, DB_PASSWORD: PG.password, DB_NAME: 'app_db', DATA_DIR: h.dir };
  var check = await post(h.base, '/setup/check', { code: h.code, values: values });
  assert.strictEqual(check.status, 200);
  assert.strictEqual(check.body.results[0].ok, false);
  assert.match(check.body.results[0].error, /could not sign in/);

  var refused = await post(h.base, '/setup/save', { code: h.code, values: values });
  assert.strictEqual(refused.status, 400);
  assert.strictEqual(refused.body.error, 'CHECK_FAILED');
  assert.ok(!envFile.readEnv(h.file).values.DB_HOST, 'nothing written');

  var notAsked = await post(h.base, '/setup/save', { code: h.code, values: Object.assign({ NODE_OPTIONS: '--evil' }, values) });
  assert.strictEqual(notAsked.status, 400);
  assert.match(notAsked.body.message, /NODE_OPTIONS is not asked/);
  var relative = await post(h.base, '/setup/save', { code: h.code, values: Object.assign({}, values, { DATA_DIR: 'data', DB_NAME: '', DB_USER: 'a\nB=1' }) });
  assert.strictEqual(relative.status, 400);
  assert.strictEqual(relative.body.error, 'NOT_COMPLETE');
  assert.strictEqual(relative.body.problems.length, 3);
  assert.ok(relative.body.problems.some(function(p) { return /absolute/.test(p); }));

  values.DB_PORT = PG.port;
  var good = await post(h.base, '/setup/check', { code: h.code, values: values });
  assert.deepStrictEqual(good.body.results.map(function(r) { return r.ok; }), [true], JSON.stringify(good.body));
});

test('saving writes both env files, removes the code and restarts', async function(t) {
  var h = await start(t);
  var values = { DB_HOST: PG.host, DB_PORT: PG.port, DB_USER: PG.user, DB_PASSWORD: PG.password, DB_NAME: 'app_db', DATA_DIR: h.dir };
  var saved = await post(h.base, '/setup/save', { code: h.code, values: values });
  assert.strictEqual(saved.status, 200, JSON.stringify(saved.body));
  assert.deepStrictEqual(saved.body.notes.map(function(n) { return n.label; }), ['First sign-in']);
  await new Promise(function(r) { setTimeout(r, 400); });
  assert.strictEqual(h.restarted.n, 1, 'onDone ran');
  assert.ok(!fs.existsSync(h.s.codeFile), 'the code is gone');

  var v = envFile.readEnv(h.file).values;
  assert.strictEqual(v.DB_PASSWORD, '', 'the plain password is not kept');
  assert.strictEqual(Buffer.from(v.DB_LOGIN, 'base64').toString(), PG.user + '@' + PG.host);
  assert.strictEqual(v.SECRET.length, 64);
  assert.strictEqual(v.OTHER, '1');
  assert.match(fs.readFileSync(h.file, 'utf8'), /^# kept/);
  assert.strictEqual(fs.statSync(h.file).mode & 0o777, 0o600);
  var shared = envFile.readEnv(h.sharedFile).values;
  assert.strictEqual(shared.DB_LOGIN, v.DB_LOGIN);
  assert.strictEqual(shared.SECRET, v.SECRET);
  assert.strictEqual(shared.DB_NAME, 'app_db');
  assert.strictEqual(shared.XEPLR_AUTH_MIGRATIONS, '/old/release', 'what setup did not change is left alone');
  assert.ok(!('DB_PASSWORD' in shared) || shared.DB_PASSWORD === '');

  var again = await post(h.base, '/setup/unlock', { code: h.code });
  assert.strictEqual(again.status, 409);
  var st = await (await fetch(h.base + '/setup/status')).json();
  assert.strictEqual(st.mode, 'restarting');
});

test('a running app: status handler, waitForSetup, and argument checks', async function(t) {
  var s = schema();
  var http = require('http');
  var server = http.createServer(setup.statusHandler(s));
  await new Promise(function(r) { server.listen(0, '127.0.0.1', r); });
  t.after(function() { server.close(); });
  var keep = process.env.ML_MAX;
  process.env.ML_MAX = '512';
  var st = await (await fetch('http://127.0.0.1:' + server.address().port + '/setup/status')).json();
  if (keep === undefined) delete process.env.ML_MAX; else process.env.ML_MAX = keep;
  assert.strictEqual(st.features.automl.on, true);
  var snap = http.createServer(setup.statusHandler(s, { env: { ML_MAX: '' } }));
  await new Promise(function(r) { snap.listen(0, '127.0.0.1', r); });
  t.after(function() { snap.close(); });
  var st2 = await (await fetch('http://127.0.0.1:' + snap.address().port + '/setup/status')).json();
  assert.strictEqual(st2.features.automl.on, false, 'the boot-time env, not the process env as changed since');

  assert.strictEqual(setup.waitForSetup(s, { SECRET: 's', DB_LOGIN: 'x', DB_NAME: 'n', DATA_DIR: '/d' }, {}), false);
  assert.throws(function() { setup.waitForSetup(s, {}, {}); }, /envFile/);
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xeplr-setup-wait-'));
  var file = path.join(dir, 'a.env');
  fs.writeFileSync(file, '');
  var ready = 0;
  var logs = [];
  var w = setup.waitForSetup(s, {}, { envFile: file, intervalMs: 50, log: { log: function(m) { logs.push(m); } }, onReady: function() { ready++; } });
  t.after(function() { w.stop(); });
  await new Promise(function(r) { setTimeout(r, 120); });
  assert.strictEqual(ready, 0);
  fs.writeFileSync(file, 'SECRET=s\nDB_LOGIN=x\nDB_NAME=n\nDATA_DIR=/d\n');
  await new Promise(function(r) { setTimeout(r, 200); });
  assert.strictEqual(ready, 1);
  assert.match(logs[0], /waiting for setup/);

  assert.throws(function() { setup.serve({ port: 1 }); }, /envFile/);
  assert.throws(function() { setup.serve({ envFile: file }); }, /port/);
  assert.strictEqual(require('../lib/serve').routeOf('/nothing'), null);
  // An existing code is kept across restarts.
  var cf = path.join(dir, 'CODE');
  var first = require('../lib/serve').ensureCode(cf);
  assert.strictEqual(require('../lib/serve').ensureCode(cf), first);
});

test('checks.postgres: stops when the asker goes away; reports a missing pg', async function() {
  var c = setup.checks.postgres({ timeoutMs: 3000 });
  var ac = new AbortController();
  var p = c.run({ DB_HOST: '10.255.255.1', DB_PORT: '5432', DB_USER: 'x', DB_PASSWORD: 'y' }, { signal: ac.signal });
  setTimeout(function() { ac.abort(); }, 50);
  var started = Date.now();
  await assert.rejects(p, /could not sign in/);
  assert.ok(Date.now() - started < 2500, 'the abort ended it before its time limit');
  var none = setup.checks.postgres({ pgPath: 'pg-not-installed-anywhere' });
  await assert.rejects(none.run({}), /pg package is not installed/);
  var results = await setup.checks.run([none], {}, ['NOT_IT']);
  assert.deepStrictEqual(results, []);
});

test('the page script parses and calls only relative URLs', function() {
  var html = require('../lib/page').html({ title: 'X' });
  var script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
  assert.doesNotThrow(function() { new Function(script); });   // eslint-disable-line no-new-func
  assert.ok(!/https?:\/\//.test(html), 'nothing loaded from elsewhere');
  assert.match(html, /prefers-color-scheme: light/);
});

test('a file that only lacked worked-out values restarts without asking anyone', async function() {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xeplr-setup-auto-'));
  var file = path.join(dir, 'production.env');
  var shared = path.join(dir, 'shared.env');
  fs.writeFileSync(file, 'DB_LOGIN=x\nDB_NAME=n\nDATA_DIR=/d\nML_MAX=1\n');
  fs.writeFileSync(shared, 'DB_NAME=n\n');
  var restarted = 0;
  var s = await setup.serve({ port: 0, envFile: file, schema: schema(), alsoWrite: [shared], log: { log: function() {} }, onDone: function() { restarted++; } });
  assert.strictEqual(s.restarting, true);
  assert.strictEqual(s.server, null);
  await s.close();
  await new Promise(function(r) { setTimeout(r, 30); });
  assert.strictEqual(restarted, 1);
  assert.strictEqual(envFile.readEnv(file).values.SECRET.length, 64);
  assert.strictEqual(envFile.readEnv(shared).values.SECRET, envFile.readEnv(file).values.SECRET, 'the long-lived copy gets it too');
  assert.ok(!fs.existsSync(path.join(dir, 'SETUP_CODE')));
});

test('a set login that cannot be read is asked again, and replaced on save', async function(t) {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xeplr-setup-invalid-'));
  var file = path.join(dir, 'production.env');
  fs.writeFileSync(file, 'SECRET=s\nDB_LOGIN=garbage\nDB_NAME=n\nDATA_DIR=' + dir + '\nDB_PORT=' + PG.port + '\n');
  var restarted = 0;
  var s = await setup.serve({ port: 0, host: '127.0.0.1', envFile: file, schema: schema(), log: { log: function() {} },
    invalid: [{ name: 'DB_LOGIN', reason: 'DB_LOGIN: cannot be decrypted with this key' }, 'OTHER_BAD'], onDone: function() { restarted++; } });
  t.after(function() { return s.close(); });
  assert.ok(s.server, 'complete on paper, but not usable: it asks');
  var base = 'http://127.0.0.1:' + s.server.address().port;
  var st = await (await fetch(base + '/setup/status')).json();
  assert.deepStrictEqual(st.problems.map(function(p) { return p.reason; }), ['DB_LOGIN: cannot be decrypted with this key', 'OTHER_BAD cannot be used']);
  var code = fs.readFileSync(path.join(dir, 'SETUP_CODE'), 'utf8').trim();
  var u = await post(base, '/setup/unlock', { code: code });
  assert.deepStrictEqual(u.body.fields.map(function(f) { return f.name; }).sort(), ['DB_HOST', 'DB_PASSWORD', 'DB_PORT', 'DB_USER']);
  var saved = await post(base, '/setup/save', { code: code, values: { DB_HOST: PG.host, DB_PORT: PG.port, DB_USER: PG.user, DB_PASSWORD: PG.password } });
  assert.strictEqual(saved.status, 200, JSON.stringify(saved.body));
  assert.strictEqual(Buffer.from(envFile.readEnv(file).values.DB_LOGIN, 'base64').toString(), PG.user + '@' + PG.host, 'the unreadable login is replaced');
  await new Promise(function(r) { setTimeout(r, 300); });
  assert.strictEqual(restarted, 1);
});
