'use strict';
// agy sessions: Antigravity CLI (Google's terminal agent, `agy`) in a CC Sessions terminal, next to
// the Claude Code ones. It reaches the app through a named pipe (agy-broker.js) and a small relay
// (src/agy/shim.js) that agy starts for its hooks and its MCP server, both set up by whoever installs
// it, not by the app, in a configuration folder of its own: %LOCALAPPDATA%\cc-sessions\agy-gemini,
// given to agy in ANTIGRAVITY_GEMINI_DIR. Not ~/.gemini, which the Antigravity editor uses and writes.
//
// Everything agy reads goes to Google. image-guard keeps it off what must not leave the machine with
// a PreToolUse hook of its own, and this file is what makes sure that guard is there: before an agy
// session starts, checkAgy() goes through all of this, and if anything fails the session does not
// start (whatever image-guard's own on/off switch says):
//   - a manifest in an administrators-only folder (C:\Program Files\ClaudeCode\hooks\agy-guard.sha256)
//     pins the sha256 of agy.exe, of agy's hooks.json and mcp_config.json (in that folder), of the guard's scripts
//     and of our relay; every file in it must exist and match;
//   - hooks.json runs nothing but files from that manifest, and has a PreToolUse hook for every tool
//     (no matcher) that runs one of the guard's scripts; each of those passes its --selftest. Our relay
//     is never in PreToolUse: it decides nothing, and agy may take an answer without a decision as a
//     deny, or, with an allow, how it would weigh that against the guard's deny is not documented;
//   - mcp_config.json starts our relay as the "cc-sessions" server;
//   - no agy plugin is installed (a plugin can bring hooks and MCP servers of its own);
//   - the project folder, and every folder above it, has no agy configuration in .agents\, .agent\
//     or .gemini\ (hooks.json, mcp_config.json, settings.json, config…) that could change the global
//     one; rules and skills (.md files) are fine. Not the user's own ~\.gemini, the Antigravity
//     editor's, which agy doesn't use here (ANTIGRAVITY_GEMINI_DIR);
//   - agy's own settings don't let it run everything without asking.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const PROGRAM_FILES = process.env.ProgramFiles || 'C:\\Program Files';
const HOOKS_DIR = path.join(PROGRAM_FILES, 'ClaudeCode', 'hooks');
const NODE = path.join(PROGRAM_FILES, 'nodejs', 'node.exe');
const MANIFEST = 'agy-guard.sha256';
const SHIM = 'cc-sessions-agy-shim.js';
// The events our relay may be in: status only, never PreToolUse (see above).
const SHIM_EVENTS = new Set(['SessionStart', 'PreInvocation', 'PostToolUse', 'PostInvocation', 'Stop']);
const SELFTEST_MS = 10000;
const MAX_MANIFEST_LINES = 50;
const EVENTS = new Set(['SessionStart', 'PreToolUse', 'PostToolUse', 'PreInvocation', 'PostInvocation', 'Stop']);
const ALL_TOOLS = new Set([undefined, null, '', '.*', '*']);
// In a project's .agents\ (or .agent\): what would be configuration rather than rules or skills.
const WORKSPACE_CONFIG = new Set(['hooks.json', 'mcp_config.json', 'settings.json', 'config.json', 'config', 'plugins']);
const SCAN_LIMIT = 2000;
// The sessions that never take part in agy's messages, whatever agy.peers says: the ones that approve
// and run things with high rights on this PC (security, the host, the director). What comes from agy
// is untrusted and may come from Google; a mistake in agy.peers must not reach them. By folder, with
// the variables expanded where the app runs.
const NEVER_MAIL = ['%USERPROFILE%\\repos\\seguridad', '%ProgramData%\\lenovo-legion\\lenovo-legion', '%USERPROFILE%\\director'];

/** NEVER_MAIL, expanded: [folder]. A variable that isn't set leaves that entry out. */
function neverMail(env = process.env) {
  const out = [];
  for (const f of NEVER_MAIL) {
    let ok = true;
    const full = f.replace(/%([^%]+)%/g, (_m, name) => {
      const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
      if (!key || !env[key]) { ok = false; return ''; }
      return env[key];
    });
    if (ok) out.push(full);
  }
  return out;
}

const same = (a, b) => path.win32.resolve(a).toLowerCase() === path.win32.resolve(b).toLowerCase();
const fail = (key, vars = {}) => ({ ok: false, key, vars });

/** Where things are, for this user (tests give their own). */
function places({ home = os.homedir(), localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), hooksDir = HOOKS_DIR, node = NODE } = {}) {
  // agy's own configuration folder (ANTIGRAVITY_GEMINI_DIR), not the editor's ~/.gemini.
  const gemini = path.join(localAppData, 'cc-sessions', 'agy-gemini');
  return {
    home,
    localAppData,
    hooksDir,
    node,
    agy: path.join(localAppData, 'agy', 'bin', 'agy.exe'),
    gemini,
    hooksJson: path.join(gemini, 'config', 'hooks.json'),
    mcpJson: path.join(gemini, 'config', 'mcp_config.json'),
    plugins: path.join(gemini, 'config', 'plugins'),
    agySettings: path.join(gemini, 'antigravity-cli', 'settings.json'),
    shim: path.join(hooksDir, SHIM),
  };
}

/** The pipe's name: the usual one, or one of its own for a data folder other than the usual (tests). */
function pipeName(otherUserData) {
  if (!otherUserData) return '\\\\.\\pipe\\cc-sessions-agy';
  return `\\\\.\\pipe\\cc-sessions-agy-${crypto.createHash('sha256').update(String(otherUserData).toLowerCase()).digest('hex').slice(0, 12)}`;
}

function sha256File(file) {
  return new Promise((resolve) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (d) => h.update(d));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', () => resolve(null));
  });
}

const isFile = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } };

/** The manifest's entries: [{ hash, file, local }] (local: a file of the hooks folder itself), or { error }. */
function readManifest(p) {
  let text;
  try { text = fs.readFileSync(path.join(p.hooksDir, MANIFEST), 'utf8'); } catch { return { missing: true }; }
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (!lines.length) return { error: 'empty' };
  if (lines.length > MAX_MANIFEST_LINES) return { error: `more than ${MAX_MANIFEST_LINES} lines` };
  const entries = [];
  for (const line of lines) {
    const m = /^([0-9a-f]{64})\s+(\S.*)$/.exec(line);
    if (!m) return { error: `bad line: ${line.slice(0, 80)}` };
    const name = m[2].trim();
    let file;
    let local = false;
    const v = /^%(USERPROFILE|LOCALAPPDATA)%\\(.+)$/i.exec(name);
    if (v) {
      const rest = v[2];
      if (rest.split(/[\\/]/).some((seg) => !seg || seg === '.' || seg === '..')) return { error: `bad path: ${name}` };
      file = path.win32.join(v[1].toUpperCase() === 'USERPROFILE' ? p.home : p.localAppData, rest);
    } else if (/^[\w.-]+$/.test(name) && name !== '.' && name !== '..') {
      file = path.join(p.hooksDir, name);
      local = true;
    } else {
      return { error: `bad name: ${name.slice(0, 80)}` };
    }
    if (entries.some((e) => same(e.file, file))) return { error: `listed twice: ${name}` };
    entries.push({ hash: m[1], file, local, name });
  }
  return { entries };
}

/** The hook handlers in agy's hooks.json: [{ hook, enabled, event, matcher, command }], or { error }. */
function readHooks(file) {
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return { error: 'hooks.json is not valid JSON' }; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { error: 'hooks.json is not an object' };
  const out = [];
  for (const [hook, def] of Object.entries(doc)) {
    if (!def || typeof def !== 'object' || Array.isArray(def)) return { error: `hook "${hook}" is not an object` };
    const enabled = def.enabled !== false;
    for (const [event, groups] of Object.entries(def)) {
      if (event === 'enabled') continue;
      if (!EVENTS.has(event)) return { error: `hook "${hook}" has an unknown event "${event}"` };
      if (!Array.isArray(groups)) return { error: `hook "${hook}", ${event}: not a list` };
      for (const g of groups) {
        if (!g || typeof g !== 'object' || !Array.isArray(g.hooks)) return { error: `hook "${hook}", ${event}: no handler list` };
        for (const h of g.hooks) {
          if (!h || h.type !== 'command' || typeof h.command !== 'string' || !h.command.trim()) {
            return { error: `hook "${hook}", ${event}: a handler that is not a command` };
          }
          out.push({ hook, enabled: enabled && h.enabled !== false, event, matcher: g.matcher, command: h.command });
        }
      }
    }
  }
  return { handlers: out };
}

/** The manifest's own files a command runs (by their full path in it). */
function filesIn(command, locals) {
  const c = command.toLowerCase();
  return locals.filter((e) => c.includes(e.file.toLowerCase()));
}

function selftest(node, file) {
  return new Promise((resolve) => {
    execFile(node, [file, '--selftest'], { timeout: SELFTEST_MS, windowsHide: true, cwd: path.dirname(file) }, (err) => {
      if (!err) return resolve({ ok: true });
      resolve({ ok: false, why: err.killed ? 'timed out' : `exit code ${err.code}` });
    });
  });
}

/**
 * Configuration in a project's .agents\, .agent\ or .gemini\, in `cwd` or any folder above it: the
 * first file found, or null. A tree too big to go through counts as found. The user's own ~\.gemini
 * (`home`'s, and the real one's when a test gives another home) is the Antigravity editor's, which agy
 * doesn't use here (it gets ANTIGRAVITY_GEMINI_DIR): not looked at.
 */
function workspaceConfig(cwd, home = os.homedir()) {
  let dir = path.win32.resolve(cwd);
  for (;;) {
    for (const sub of ['.agents', '.agent', '.gemini']) {
      if (sub === '.gemini' && (same(dir, home) || same(dir, os.homedir()))) continue;
      const root = path.join(dir, sub);
      let st;
      try { st = fs.statSync(root); } catch { continue; }
      if (!st.isDirectory()) return root;
      let seen = 0;
      const stack = [[root, 0]];
      while (stack.length) {
        const [d, depth] = stack.pop();
        let names;
        try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { return d; }
        for (const e of names) {
          if (++seen > SCAN_LIMIT) return root;
          const full = path.join(d, e.name);
          if (WORKSPACE_CONFIG.has(e.name.toLowerCase())) return full;
          if (e.isDirectory()) {
            if (depth >= 6) return full;
            stack.push([full, depth + 1]);
          }
        }
      }
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** What in agy's own settings would let it go ahead without asking: a short reason, or null. */
function unsafeSettings(file) {
  if (!isFile(file)) return null;
  let s;
  try { s = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return 'its settings.json cannot be read'; }
  if (!s || typeof s !== 'object') return 'its settings.json is not an object';
  if (s.toolPermission === 'always-proceed') return 'toolPermission is always-proceed';
  if (s.agentMode === 'auto') return 'agentMode is auto';
  if (s.allowNonWorkspaceAccess === true) return 'allowNonWorkspaceAccess is on';
  const flat = JSON.stringify(s);
  if (/"[^"]*dangerously[^"]*"\s*:\s*true/i.test(flat)) return 'a "dangerously…" setting is on';
  const allow = s.permissions && Array.isArray(s.permissions.allow) ? s.permissions.allow : [];
  const wide = allow.find((r) => typeof r === 'string' && (/^\s*\*\s*$/.test(r) || /^\s*(command|write_file|unsandboxed|mcp|execute_url)\(\s*\*?\s*\)\s*$/i.test(r)));
  if (wide) return `permissions.allow has "${wide}"`;
  return null;
}

/**
 * Whether an agy session may start in `cwd`: { ok: true, agy, status } (status: our status hooks are
 * set up), or { ok: false, key, vars } (an i18n key under agy.*, with what failed).
 */
async function checkAgy({ cwd, ...where } = {}) {
  const p = places(where);
  const agy = p.agy; // only where its installer puts it, the path the guard's manifest pins
  if (!path.win32.isAbsolute(agy) || !isFile(agy)) return fail('agy.notFound', { path: agy });
  if (!isFile(p.node)) return fail('agy.noNode', { path: p.node });

  const man = readManifest(p);
  if (man.missing) return fail('agy.noManifest', { path: path.join(p.hooksDir, MANIFEST) });
  if (man.error) return fail('agy.badManifest', { why: man.error });
  for (const must of [agy, p.hooksJson, p.mcpJson]) {
    if (!man.entries.some((e) => same(e.file, must))) return fail('agy.notPinned', { file: must });
  }
  const hashes = await Promise.all(man.entries.map((e) => sha256File(e.file)));
  for (let i = 0; i < man.entries.length; i++) {
    if (hashes[i] === null) return fail('agy.missingFile', { file: man.entries[i].file });
    if (hashes[i] !== man.entries[i].hash) return fail('agy.hashMismatch', { file: man.entries[i].file });
  }
  const locals = man.entries.filter((e) => e.local);

  const hooks = readHooks(p.hooksJson);
  if (hooks.error) return fail('agy.badHooks', { why: hooks.error });
  for (const h of hooks.handlers) {
    const files = filesIn(h.command, locals);
    if (!files.length) return fail('agy.badHooks', { why: `hook "${h.hook}" (${h.event}) runs something that is not in the manifest` });
    if (files.some((e) => e.name.toLowerCase() === SHIM) && !SHIM_EVENTS.has(h.event)) {
      return fail('agy.badHooks', { why: `hook "${h.hook}" runs the app's relay in ${h.event}` });
    }
  }
  const guards = new Map();
  for (const h of hooks.handlers) {
    if (!h.enabled || h.event !== 'PreToolUse' || !ALL_TOOLS.has(h.matcher)) continue;
    for (const e of filesIn(h.command, locals)) if (e.name.toLowerCase() !== SHIM) guards.set(e.file.toLowerCase(), e.file);
  }
  if (!guards.size) return fail('agy.noGuard');
  for (const file of guards.values()) {
    const r = await selftest(p.node, file);
    if (!r.ok) return fail('agy.selftest', { file, why: r.why });
  }
  const shimFor = (event) => hooks.handlers.some((h) => h.enabled && h.event === event && filesIn(h.command, locals).some((e) => e.name.toLowerCase() === SHIM));
  const status = ['SessionStart', 'PreInvocation', 'Stop'].every(shimFor);

  let mcp;
  try { mcp = JSON.parse(fs.readFileSync(p.mcpJson, 'utf8').replace(/^\uFEFF/, '')); } catch { return fail('agy.badMcp', { why: 'mcp_config.json is not valid JSON' }); }
  const ours = mcp && mcp.mcpServers && mcp.mcpServers['cc-sessions'];
  if (!ours || typeof ours.command !== 'string' || !same(ours.command, p.node) || !Array.isArray(ours.args) ||
      ours.args.length !== 2 || typeof ours.args[0] !== 'string' || !same(ours.args[0], p.shim) || ours.args[1] !== 'mcp') {
    return fail('agy.badMcp', { why: 'the "cc-sessions" server is not our relay' });
  }

  try {
    if (fs.readdirSync(p.plugins).length) return fail('agy.plugins', { dir: p.plugins });
  } catch { /* none */ }
  const ws = workspaceConfig(cwd, p.home);
  if (ws) return fail('agy.workspaceConfig', { file: ws });
  const unsafe = unsafeSettings(p.agySettings);
  if (unsafe) return fail('agy.unsafeSettings', { why: unsafe });
  return { ok: true, agy, status };
}

// What doesn't go into agy's environment from the app's: agy's and Gemini's own variables (one of
// them grants permissions: ANTIGRAVITY_PERM_GRANTS), Node's, and those that load code or change
// certificates in a process (the ones the weekly drift check watches).
const DROP_ENV = /^(ANTIGRAVITY_|GEMINI_|NODE_|OPENSSL_|SSL_CERT_|COR_|CORECLR_|CC_SESSIONS_(GUARD|HOOK|MCP))|^(NODE_OPTIONS|DOTNET_STARTUP_HOOKS|__COMPAT_LAYER)$/i;

/**
 * agy's environment: the app's, without Claude Code's session variables (done by the caller) nor
 * DROP_ENV, plus its configuration folder and where the pipe is. No token of any kind: the app tells
 * the session by its processes.
 */
function agyEnv(base, pipe, geminiDir) {
  const env = { ...base };
  for (const k of Object.keys(env)) if (DROP_ENV.test(k)) delete env[k];
  env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  env.CC_SESSIONS_AGY = '1';
  env.CC_SESSIONS_AGY_PIPE = pipe;
  return env;
}

module.exports = { checkAgy, places, pipeName, agyEnv, neverMail, NEVER_MAIL, readManifest, readHooks, workspaceConfig, unsafeSettings, HOOKS_DIR, NODE, SHIM, MANIFEST };
