// LIVE CHECKS the setup page runs before it saves anything: a login that does
// not work is refused on the page, not discovered by a crashing service.
//
// A check is { name, label, settings: [names it reads], run: async (values, { signal }) }
// — it throws (or rejects) with a message a person can act on.

/**
 * Sign in to Postgres with the given login and run SELECT 1, inside a time
 * limit that reaches the database too (statement_timeout), and stopped when
 * the asker goes away (signal). `pg` is the app's own dependency.
 *
 *   postgres({ host: 'DB_HOST', port: 'DB_PORT', user: 'DB_USER', password: 'DB_PASSWORD', database: 'postgres' })
 *
 * Names are setting names; `database` is the database signed in to for the
 * test only (the maintenance database by default: the app's own may not exist
 * yet — it creates it on its first start).
 */
function postgres(names) {
  names = names || {};
  var keys = {
    host: names.host || 'DB_HOST', port: names.port || 'DB_PORT',
    user: names.user || 'DB_USER', password: names.password || 'DB_PASSWORD'
  };
  return {
    name: names.name || 'database',
    label: names.label || 'Database login',
    settings: [keys.host, keys.port, keys.user, keys.password],
    run: async function(values, opts) {
      var pg;
      try { pg = require(names.pgPath || 'pg'); } catch (err) { throw new Error('cannot test the database: the pg package is not installed'); }
      var signal = opts && opts.signal;
      var client = new pg.Client({
        host: values[keys.host],
        port: parseInt(values[keys.port] || '5432', 10),
        user: values[keys.user],
        password: values[keys.password],
        database: names.database || 'postgres',
        connectionTimeoutMillis: names.timeoutMs || 8000,
        statement_timeout: names.timeoutMs || 8000,
        query_timeout: names.timeoutMs || 8000
      });
      // Stopped means stopped now: the connect is abandoned (and the socket
      // closed), not left to run out its time limit.
      var onAbort;
      var aborted = new Promise(function(resolve, reject) {
        onAbort = function() { client.end().catch(function() {}); reject(new Error('stopped')); };
        if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
      });
      aborted.catch(function() {});
      try {
        await Promise.race([client.connect().then(function() { return client.query('SELECT 1'); }), aborted]);
      } catch (err) {
        throw new Error('could not sign in to ' + values[keys.host] + ': ' + (err.message || err.code || 'no answer'));
      } finally {
        if (signal) signal.removeEventListener('abort', onAbort);
        // Not awaited after a stop: ending a connect still in flight waits for it.
        var ending = client.end().catch(function() {});
        if (!signal || !signal.aborted) await ending;
      }
    }
  };
}

/** Run every check touching one of `names`. → [{ name, label, ok, error }] */
async function runChecks(checks, values, names, opts) {
  var out = [];
  for (var i = 0; i < checks.length; i++) {
    var c = checks[i];
    if (names && !c.settings.some(function(n) { return names.indexOf(n) !== -1; })) continue;
    try {
      await c.run(values, opts || {});
      out.push({ name: c.name, label: c.label || c.name, ok: true });
    } catch (err) {
      out.push({ name: c.name, label: c.label || c.name, ok: false, error: err.message });
    }
  }
  return out;
}

module.exports = { postgres: postgres, runChecks: runChecks };
