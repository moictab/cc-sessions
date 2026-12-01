#!/usr/bin/env node
'use strict';
// The relay agy (Antigravity CLI) runs for CC Sessions, from its global configuration: as a hook
// (`shim.js hook`) and as the "cc-sessions" MCP server (`shim.js mcp`, over stdio). It only carries
// lines between agy and the app's named pipe (src/main/agy-broker.js); it says nothing about who it
// is, since the app takes that from Windows. It decides nothing either: image-guard's hook is what
// guards agy, not this.
//
// Outside CC Sessions (agy started in a terminal of your own, or the app closed) there is nobody on
// the other end: as a hook it prints nothing, and as an MCP server it answers with no tools.
//
// It runs from C:\Program Files\ClaudeCode\hooks\cc-sessions-agy-shim.js, a copy installed with the
// guard and pinned in its manifest (see src/main/agy.js). Plain Node, no dependencies.

const net = require('net');

const DEFAULT_PIPE = '\\\\.\\pipe\\cc-sessions-agy';
const PIPE_RX = /^\\\\\.\\pipe\\cc-sessions-agy(-[0-9a-f]{12})?$/;
const PIPE = PIPE_RX.test(process.env.CC_SESSIONS_AGY_PIPE || '') ? process.env.CC_SESSIONS_AGY_PIPE : DEFAULT_PIPE;
const CONNECT_MS = 3000;
const HOOK_MS = 8000;
const MAX_INPUT = 1024 * 1024;

function connect() {
  return new Promise((resolve) => {
    const s = net.connect(PIPE);
    const timer = setTimeout(() => { s.destroy(); resolve(null); }, CONNECT_MS);
    s.once('connect', () => { clearTimeout(timer); resolve(s); });
    s.once('error', () => { clearTimeout(timer); resolve(null); });
  });
}

function readStdin(max) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    process.stdin.on('data', (d) => { size += d.length; if (size <= max) chunks.push(d); });
    process.stdin.on('end', () => resolve(size <= max ? Buffer.concat(chunks).toString('utf8') : null));
    process.stdin.on('error', () => resolve(null));
  });
}

/** Lines out of a stream, as they come. */
function lines(stream, onLine) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line.trim()) onLine(line);
    }
  });
  return () => { const rest = buf.trim(); buf = ''; if (rest) onLine(rest); };
}

async function hook() {
  const raw = await readStdin(MAX_INPUT);
  let input = null;
  try { input = raw ? JSON.parse(raw) : null; } catch { /* not JSON */ }
  if (!input || typeof input !== 'object') return;
  const s = await connect();
  if (!s) return;
  const answer = await new Promise((resolve) => {
    const timer = setTimeout(() => { s.destroy(); resolve(''); }, HOOK_MS);
    let first = null;
    lines(s, (line) => { if (first === null) { first = line; clearTimeout(timer); s.end(); resolve(line); } });
    s.on('close', () => { clearTimeout(timer); resolve(first || ''); });
    s.on('error', () => {});
    s.write(JSON.stringify({ kind: 'hook', event: String(process.argv[3] || input.hookEventName || ''), input }) + '\n');
  });
  // The app answers {"out": <what to print, or null>}.
  let out = null;
  try { out = JSON.parse(answer).out; } catch { /* nothing */ }
  if (out === null || out === undefined) return;
  await new Promise((r) => process.stdout.write(typeof out === 'string' ? out : JSON.stringify(out), r));
}

/** An MCP server with no tools, for when the app isn't there. */
function offline() {
  const reply = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
  const flush = lines(process.stdin, (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (!m || m.id === undefined || m.id === null || typeof m.method !== 'string') return;
    if (m.method === 'initialize') {
      reply({ jsonrpc: '2.0', id: m.id, result: {
        protocolVersion: (m.params && m.params.protocolVersion) || '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'cc-sessions', version: '0' },
        instructions: 'This agy is not running inside CC Sessions (or CC Sessions is closed): no tools.',
      } });
    } else if (m.method === 'tools/list') reply({ jsonrpc: '2.0', id: m.id, result: { tools: [] } });
    else if (m.method === 'ping') reply({ jsonrpc: '2.0', id: m.id, result: {} });
    else reply({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'CC Sessions is not available' } });
  });
  process.stdin.on('end', flush);
}

async function mcp() {
  const s = await connect();
  if (!s) return offline();
  s.on('error', () => {});
  s.write(JSON.stringify({ kind: 'mcp' }) + '\n');
  const flushIn = lines(process.stdin, (line) => s.write(line + '\n'));
  const flushOut = lines(s, (line) => process.stdout.write(line + '\n'));
  process.stdin.on('end', () => { flushIn(); s.end(); });
  s.on('close', () => { flushOut(); process.exit(0); });
}

const mode = process.argv[2];
if (mode === 'hook') hook().catch(() => {}).finally(() => process.exit(0));
else if (mode === 'mcp') mcp().catch(() => process.exit(0));
else { process.stderr.write('usage: shim.js hook [event] | mcp\n'); process.exit(2); }
