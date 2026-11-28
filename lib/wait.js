// THE OTHER PROCESSES OF AN APP while it is being set up (an auth service, a
// scheduler): they need the same core settings, but only one process serves
// the setup page. Rather than crash and be restarted every few seconds — a
// journal full of the same stack trace — each one waits, watching the env
// file, and exits 75 once the file holds every core setting, so its service
// manager starts it again with them.
//
//   if (setup.waitForSetup(schema, process.env, { envFile, appName })) return;
//
// Returns false (and does nothing) when nothing core is missing. The watch is
// the one thing keeping the process alive while it waits, so — unlike every
// other timer in these packages — it is deliberately NOT unref()ed.

var fs = require('fs');
var path = require('path');
var envFile = require('./envFile');
var schemaLib = require('./schema');

function waitForSetup(schema, env, opts) {
  opts = opts || {};
  var missingNow = schemaLib.missing(schema, env).core;
  if (!missingNow.length) return false;
  if (!opts.envFile) throw new Error('setup.waitForSetup: envFile is required');
  var file = path.resolve(opts.envFile);
  var log = opts.log || console;
  var name = opts.appName || 'app';
  var exit = opts.onReady || function() { process.exit(75); };
  log.log('[' + name + '] waiting for setup: ' + missingNow.length + ' core setting(s) missing (' + missingNow.join(', ') + '). Open /setup on the app.');
  var timer = null;
  function look() {
    var now = Object.assign({}, env, envFile.readEnv(file).values);
    if (schemaLib.missing(schema, now).core.length) return;
    clearInterval(timer);
    log.log('[' + name + '] setup is done; restarting with the new settings');
    exit();
  }
  timer = setInterval(look, opts.intervalMs || 2000);
  return { stop: function() { clearInterval(timer); } };
}

module.exports = { waitForSetup: waitForSetup };
