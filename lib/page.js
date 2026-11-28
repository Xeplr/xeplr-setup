// THE SETUP PAGE: one self-contained HTML page (no scripts or styles from
// anywhere else — the server may have no outbound network). It asks for the
// setup code, then shows only the settings still missing, tests the database
// before saving, and waits for the restart. Works under any mount prefix
// (/setup or, behind nginx, /api/setup): every call is relative to its own URL.

function esc(s) {
  return String(s).replace(/[&<>"']/g, function(c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
}

var CSS = [
  ':root{--xeplr-setup-bg:#11141a;--xeplr-setup-card:#1a1f28;--xeplr-setup-line:#2c3441;--xeplr-setup-text:#e6e9ef;--xeplr-setup-muted:#9aa4b2;--xeplr-setup-accent:#4f8cff;--xeplr-setup-bad:#ff6b6b;--xeplr-setup-good:#3ecf8e}',
  '@media (prefers-color-scheme: light){:root:not([data-theme="dark"]){--xeplr-setup-bg:#f5f6f8;--xeplr-setup-card:#fff;--xeplr-setup-line:#d9dde3;--xeplr-setup-text:#1b1f24;--xeplr-setup-muted:#5b6573;--xeplr-setup-accent:#2563eb;--xeplr-setup-bad:#c62828;--xeplr-setup-good:#1b8a5a}}',
  '*{box-sizing:border-box}body{margin:0;background:var(--xeplr-setup-bg);color:var(--xeplr-setup-text);font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}',
  '.xeplr-setup-wrap{max-width:640px;margin:0 auto;padding:32px 16px}',
  '.xeplr-setup-card{background:var(--xeplr-setup-card);border:1px solid var(--xeplr-setup-line);border-radius:10px;padding:24px}',
  'h1{font-size:20px;margin:0 0 4px}.xeplr-setup-sub{color:var(--xeplr-setup-muted);margin:0 0 20px}',
  '.xeplr-setup-field{margin:0 0 16px}.xeplr-setup-field label{display:block;font-weight:600;margin-bottom:4px}',
  '.xeplr-setup-help{color:var(--xeplr-setup-muted);font-size:13px;margin-top:4px}',
  '.xeplr-setup-name{color:var(--xeplr-setup-muted);font:12px ui-monospace,monospace;font-weight:400;margin-left:6px}',
  'input{width:100%;padding:9px 10px;border-radius:6px;border:1px solid var(--xeplr-setup-line);background:var(--xeplr-setup-bg);color:var(--xeplr-setup-text);font:inherit}',
  '.xeplr-setup-actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:20px}',
  'button{padding:9px 16px;border-radius:6px;border:1px solid var(--xeplr-setup-accent);background:var(--xeplr-setup-accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}',
  'button.xeplr-setup-ghost{background:transparent;color:var(--xeplr-setup-accent)}button:disabled{opacity:.6;cursor:wait}',
  '.xeplr-setup-msg{margin-top:16px;white-space:pre-wrap}.xeplr-setup-bad{color:var(--xeplr-setup-bad)}.xeplr-setup-good{color:var(--xeplr-setup-good)}',
  'code{font:13px ui-monospace,monospace;word-break:break-all}'
].join('\n');

var SCRIPT = [
  '(function(){',
  'var base = location.pathname.replace(/\\/+$/, "");',
  'var code = "";',
  'var form = document.getElementById("xeplr-setup-form");',
  'var msg = document.getElementById("xeplr-setup-msg");',
  'function say(text, kind){ msg.className = "xeplr-setup-msg " + (kind ? "xeplr-setup-" + kind : ""); msg.textContent = text; }',
  'function post(what, body){ body.code = code; return fetch(base + "/" + what, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(function(r){ return r.json().then(function(j){ j._status = r.status; return j; }); }); }',
  'function values(){ var v = {}; form.querySelectorAll("input[data-name]").forEach(function(i){ v[i.getAttribute("data-name")] = i.value; }); return v; }',
  'function el(tag, attrs, text){ var e = document.createElement(tag); Object.keys(attrs || {}).forEach(function(k){ e.setAttribute(k, attrs[k]); }); if (text != null) e.textContent = text; return e; }',
  'function busy(on){ form.querySelectorAll("button").forEach(function(b){ b.disabled = on; }); }',
  'function render(r){',
  '  form.innerHTML = "";',
  '  if (!r.fields.length) { say("Nothing is missing — the server is starting.", "good"); return; }',
  '  r.fields.forEach(function(f){',
  '    var box = el("div", { "class": "xeplr-setup-field" });',
  '    var label = el("label", { "for": "f-" + f.name }, f.label + (f.optional ? " (optional)" : ""));',
  '    label.appendChild(el("span", { "class": "xeplr-setup-name" }, f.name));',
  '    box.appendChild(label);',
  '    var input = el("input", { id: "f-" + f.name, "data-name": f.name, type: f.secret ? "password" : "text", autocomplete: "off", spellcheck: "false" });',
  '    input.value = f.value || "";',
  '    box.appendChild(input);',
  '    if (f.help) box.appendChild(el("div", { "class": "xeplr-setup-help" }, f.help));',
  '    if (f.problem) box.appendChild(el("div", { "class": "xeplr-setup-help xeplr-setup-bad" }, f.problem));',
  '    form.appendChild(box);',
  '  });',
  '  var actions = el("div", { "class": "xeplr-setup-actions" });',
  '  if (r.checks.length) { var t = el("button", { type: "button", "class": "xeplr-setup-ghost" }, "Test the database"); t.onclick = test; actions.appendChild(t); }',
  '  var s = el("button", { type: "submit" }, "Save and start"); actions.appendChild(s);',
  '  form.appendChild(actions);',
  '  form.onsubmit = save;',
  '}',
  'function test(){ busy(true); say("Testing…"); post("check", { values: values() }).then(function(r){ busy(false); if (r._status !== 200) return say(r.message || r.error, "bad"); if (!r.results.length) return say("Nothing to test for these settings.");',
  '  say(r.results.map(function(x){ return (x.ok ? "✓ " : "✗ ") + x.label + (x.ok ? " works" : ": " + x.error); }).join("\\n"), r.results.every(function(x){ return x.ok; }) ? "good" : "bad"); }).catch(function(e){ busy(false); say(String(e), "bad"); }); }',
  'function save(ev){ ev.preventDefault(); busy(true); say("Testing and saving…"); post("save", { values: values() }).then(function(r){ if (r._status !== 200) { busy(false); return say((r.problems || [r.message || r.error]).join("\\n"), "bad"); }',
  '  var lines = [r.message]; (r.notes || []).forEach(function(n){ lines.push(n.label + ": in " + n.file + " on the server."); });',
  '  form.innerHTML = ""; say(lines.join("\\n"), "good"); wait(); }).catch(function(e){ busy(false); say(String(e), "bad"); }); }',
  'function wait(){ var n = 0; var t = setInterval(function(){ n++; fetch(base + "/status").then(function(r){ return r.json(); }).then(function(j){ if (j.mode === "running") { clearInterval(t); say("Set up. Opening the app…", "good"); setTimeout(function(){ location.href = "/"; }, 1500); } }).catch(function(){}); if (n > 120) clearInterval(t); }, 2000); }',
  'document.getElementById("xeplr-setup-unlock").onsubmit = function(ev){ ev.preventDefault(); code = document.getElementById("xeplr-setup-code").value.trim(); busy(true); post("unlock", {}).then(function(r){ busy(false);',
  '  if (r._status !== 200) return say(r.message || r.error, "bad"); document.getElementById("xeplr-setup-unlock").remove(); say(""); render(r); }).catch(function(e){ busy(false); say(String(e), "bad"); }); };',
  '})();'
].join('\n');

function html(opts) {
  var title = esc((opts && opts.title) || 'Setup');
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex"><title>Set up ' + title + '</title><style>' + CSS + '</style></head><body>' +
    '<div class="xeplr-setup-wrap"><div class="xeplr-setup-card">' +
    '<h1>Set up ' + title + '</h1><p class="xeplr-setup-sub">A few settings are needed before this server can start. Nothing here is saved until it works.</p>' +
    '<form id="xeplr-setup-unlock"><div class="xeplr-setup-field"><label for="xeplr-setup-code">Setup code</label>' +
    '<input id="xeplr-setup-code" autocomplete="off" spellcheck="false" placeholder="XXXX-XXXX-XXXX-XXXX">' +
    '<div class="xeplr-setup-help">On the server, in the SETUP_CODE file the deploy log names.</div></div>' +
    '<div class="xeplr-setup-actions"><button type="submit">Continue</button></div></form>' +
    '<form id="xeplr-setup-form"></form><div id="xeplr-setup-msg" class="xeplr-setup-msg"></div>' +
    '</div></div><script>' + SCRIPT + '</script></body></html>';
}

module.exports = { html: html };
