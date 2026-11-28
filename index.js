// @xeplr/setup — a deploy never fails because of settings.
//
// The app describes its settings once (schema); this package works out what it
// can, asks for the rest on one setup page served by the app itself, and tells
// the app which features are off for a missing setting. See README.md.

var schema = require('./lib/schema');
var prepare = require('./lib/prepare');
var serve = require('./lib/serve');
var checks = require('./lib/checks');
var envFile = require('./lib/envFile');
var wait = require('./lib/wait');

module.exports = {
  // the schema
  normalize: schema.normalize,
  fromRequired: schema.fromRequired,
  missing: schema.missing,
  verify: schema.verify,
  fields: schema.fields,
  status: schema.status,
  // filling it in
  prepare: prepare.prepare,
  password: prepare.password,
  // setup mode
  serve: serve.serve,
  statusHandler: serve.statusHandler,
  waitForSetup: wait.waitForSetup,
  RESTART_CODE: serve.RESTART_CODE,
  // live checks
  checks: { postgres: checks.postgres, run: checks.runChecks },
  // the env file
  envFile: envFile
};
