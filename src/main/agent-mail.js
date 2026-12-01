'use strict';
// Messages between an agy session (Antigravity CLI, see agy.js) and the Claude Code sessions it may
// work with. Claude Code's own SendMessage doesn't reach agy, so these go through the app: the
// sender calls send_message on our MCP server, and the app types a fixed line into the recipient
// when it's free. The text itself never goes through the terminal: a Claude session gets it as that
// prompt's hook context, an agy session reads it with read_message. Who sent it is what the app
// knows of the session the call came from, never what the text says.
//
// Bodies are kept only in memory, until read and for a day at most. What's written down
// (agent-mail.jsonl, in the app's data folder) is metadata: when, who to whom, size and sha256.

const fs = require('fs');
const crypto = require('crypto');

const LIMITS = {
  text: 4000, // characters per message
  perWindow: 10, // messages a session may send…
  windowMs: 10 * 60 * 1000, // …in this long
  pending: 20, // waiting for one recipient
  ttlMs: 24 * 60 * 60 * 1000, // a body is forgotten after this, read or not
};
const MAX_LOG = 1024 * 1024;

class AgentMail {
  constructor({ file = null, now = Date.now } = {}) {
    this.file = file;
    this.now = now;
    this.seq = 0;
    this.messages = new Map(); // id -> { id, from, to, text, at, sha, delivered, readAt }
    this.sent = new Map(); // session id -> [times it sent at]
  }

  /**
   * A message from one session to another (`from`, `to`: { id, name, cwd, kind }), already allowed by
   * the caller. { ok: true, message } or { ok: false, error } (read by the model, in English).
   */
  post(from, to, text) {
    this.purge();
    const body = typeof text === 'string' ? text.replace(/\r\n?/g, '\n').trim() : '';
    if (!body) return { ok: false, error: 'text is required' };
    if (body.length > LIMITS.text) return { ok: false, error: `text has ${body.length} characters, at most ${LIMITS.text}` };
    const now = this.now();
    const times = (this.sent.get(from.id) || []).filter((t) => now - t < LIMITS.windowMs);
    if (times.length >= LIMITS.perWindow) {
      this.log('refused', { from, to, text: body, why: 'rate' });
      return { ok: false, error: `this session already sent ${LIMITS.perWindow} messages in the last ${LIMITS.windowMs / 60000} minutes; wait a little` };
    }
    if (this.pendingFor(to.id).length >= LIMITS.pending) {
      this.log('refused', { from, to, text: body, why: 'full' });
      return { ok: false, error: `${to.name} already has ${LIMITS.pending} messages waiting; wait until it reads them` };
    }
    times.push(now);
    this.sent.set(from.id, times);
    this.seq += 1;
    const m = {
      id: `M${this.seq}`,
      from: pick(from),
      to: pick(to),
      text: body,
      at: now,
      sha: crypto.createHash('sha256').update(body).digest('hex'),
      delivered: false,
      readAt: null,
    };
    this.messages.set(m.id, m);
    this.log('sent', m);
    return { ok: true, message: m };
  }

  get(id) {
    this.purge();
    return this.messages.get(String(id || '').trim().toUpperCase()) || null;
  }

  /** Not yet delivered to that session, oldest first. */
  pendingFor(sessionId) {
    return [...this.messages.values()].filter((m) => m.to.id === sessionId && !m.delivered).sort((a, b) => a.at - b.at);
  }

  delivered(id) {
    const m = this.messages.get(id);
    if (!m || m.delivered) return;
    m.delivered = true;
    this.log('delivered', m);
  }

  /** The message, for the session it was sent to only (and marked as read); null otherwise. */
  read(sessionId, id) {
    const m = this.get(id);
    if (!m || m.to.id !== sessionId) return null;
    if (!m.delivered) this.delivered(m.id);
    if (!m.readAt) { m.readAt = this.now(); this.log('read', m); }
    return m;
  }

  /** A session went away: what was waiting for it goes too. */
  forget(sessionId) {
    for (const m of [...this.messages.values()]) {
      if (m.to.id === sessionId && !m.delivered) { this.log('dropped', m); this.messages.delete(m.id); }
    }
    this.sent.delete(sessionId);
  }

  purge() {
    const now = this.now();
    for (const m of [...this.messages.values()]) {
      if (now - m.at > LIMITS.ttlMs) {
        if (!m.delivered) this.log('expired', m);
        this.messages.delete(m.id);
      }
    }
  }

  log(event, m) {
    if (!this.file) return;
    const text = m.text || '';
    const line = {
      at: new Date(this.now()).toISOString(),
      event,
      ...(m.id ? { id: m.id } : {}),
      from: { name: m.from.name, kind: m.from.kind, folder: m.from.cwd },
      to: { name: m.to.name, kind: m.to.kind, folder: m.to.cwd },
      size: text.length,
      sha256: m.sha || crypto.createHash('sha256').update(text).digest('hex'),
      ...(m.why ? { why: m.why } : {}),
    };
    try {
      try { if (fs.statSync(this.file).size > MAX_LOG) fs.renameSync(this.file, this.file + '.1'); } catch { /* none yet */ }
      fs.appendFileSync(this.file, JSON.stringify(line) + '\n');
    } catch (err) {
      console.error('[mail] could not write the log', err.message);
    }
  }
}

const pick = (s) => ({ id: s.id, name: s.name, cwd: s.cwd, kind: s.kind || 'claude' });

module.exports = { AgentMail, LIMITS };
