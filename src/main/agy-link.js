'use strict';
// What comes through the agy pipe (agy-broker.js): each connection is one of src/agy/shim.js's, from
// a hook of agy's or from its MCP server. The first line says which:
//   {"kind":"hook","event":"Stop","input":{…}}   one answer, {"out": null}, and it's closed
//   {"kind":"mcp"}                               then JSON-RPC, one message per line, both ways
// The session is the agy session whose process the connection comes from (its chain of process ids,
// from Windows): nothing the relay says counts for that. And the client itself must be our relay:
// Node from Program Files running cc-sessions-agy-shim.js, as Windows reports its program and command
// line. A process of this user can make Windows record another parent for a child it starts
// (PROC_THREAD_ATTRIBUTE_PARENT_PROCESS), so the chain alone would let any program pass for agy's.
// A connection from no agy session of ours (agy started outside the app, or something else) gets
// nothing: an empty answer to a hook, and an MCP server with no tools.

const path = require('path');
const { rpcResult, rpcError } = require('./mcp');

const MAX_CONNS = 64;
const MAX_LINES_PER_CONN = 10000;

class AgyLink {
  /**
   * `mcp`: createMcpHandler()'s handle, called with via 'agy'; `relay`: { node, shim }, the program and
   * the script a client must be (agy.js places()).
   */
  constructor({ broker, manager, mcp, relay }) {
    this.relay = relay;
    this.broker = broker;
    this.manager = manager;
    this.mcp = mcp;
    this.conns = new Map(); // conn -> { who, kind, lines }
    broker.on('open', (conn, chain, client) => this.open(conn, chain, client));
    broker.on('line', (conn, text) => this.line(conn, text));
    broker.on('close', (conn) => this.conns.delete(conn));
  }

  /** Whether the client is our relay: Node from where it should be, running the shim from where it should be. */
  isRelay(client) {
    if (!client || !client.image || !client.cmdline || !this.relay) return false;
    const same = (a, b) => path.win32.resolve(a).toLowerCase() === path.win32.resolve(b).toLowerCase();
    if (!same(client.image, this.relay.node)) return false;
    // "C:\Program Files\nodejs\node.exe" "...\cc-sessions-agy-shim.js" hook|mcp [event]
    const args = (client.cmdline.match(/"[^"]*"|\S+/g) || []).map((a) => a.replace(/^"|"$/g, ''));
    return args.length >= 3 && same(args[1], this.relay.shim) && (args[2] === 'hook' || args[2] === 'mcp');
  }

  open(conn, chain, client) {
    if (this.conns.size >= MAX_CONNS) { this.broker.end(conn); return; }
    const relay = this.isRelay(client);
    const who = relay ? this.manager.agyByChain(chain) : null;
    if (!relay) console.warn(`[agy] a connection to the pipe from a program that is not our relay (${client && client.image ? path.basename(client.image) : 'unknown'})`);
    else if (!who) console.warn(`[agy] a connection to the pipe from no agy session of ours (${chain ? chain.slice(0, 4).join(' ') : 'unknown process'})`);
    this.conns.set(conn, { who, kind: null, lines: 0 });
  }

  line(conn, text) {
    const c = this.conns.get(conn);
    if (!c) return;
    if (++c.lines > MAX_LINES_PER_CONN) { this.broker.end(conn); return; }
    let msg;
    try { msg = JSON.parse(text); } catch { msg = null; }
    // Still that session's running process? (A restart starts a new one; the old one's relays are out.)
    const id = c.who && this.manager.agyStill(c.who) ? c.who.id : null;
    if (!c.kind) {
      if (msg && msg.kind === 'hook') {
        c.kind = 'hook';
        let out = null;
        try { if (id) out = this.manager.handleAgyHook(id, msg.event, msg.input); } catch (err) { console.error('[agy] hook', err); }
        this.broker.send(conn, JSON.stringify({ out }));
        this.broker.end(conn);
      } else if (msg && msg.kind === 'mcp') {
        c.kind = 'mcp';
      } else {
        this.broker.end(conn);
      }
      return;
    }
    if (c.kind !== 'mcp' || !msg) return;
    this.mcpMessage(conn, id, msg).catch((err) => console.error('[agy] mcp', err));
  }

  async mcpMessage(conn, id, msg) {
    let reply;
    if (id) {
      reply = await this.mcp(id, msg, null, 'agy');
    } else {
      // Not one of our agy sessions: a server with no tools.
      const isRequest = msg && msg.id !== undefined && msg.id !== null && typeof msg.method === 'string';
      if (!isRequest) return;
      if (msg.method === 'initialize') {
        reply = rpcResult(msg.id, {
          protocolVersion: (msg.params && typeof msg.params.protocolVersion === 'string' && msg.params.protocolVersion) || '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'cc-sessions', title: 'CC Sessions', version: '0' },
          instructions: 'This agy is not one of the sessions CC Sessions runs: no tools.',
        });
      } else if (msg.method === 'tools/list') reply = rpcResult(msg.id, { tools: [] });
      else if (msg.method === 'ping') reply = rpcResult(msg.id, {});
      else reply = rpcError(msg.id, -32001, 'This agy is not one of the sessions CC Sessions runs');
    }
    if (reply && this.conns.has(conn)) this.broker.send(conn, JSON.stringify(reply));
  }
}

module.exports = { AgyLink };
