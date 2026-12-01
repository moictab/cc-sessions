'use strict';
// The named pipe that agy sessions (Antigravity CLI, see agy.js) reach CC Sessions through: their
// hooks and their MCP server are one small relay each (src/agy/shim.js), started by agy, which
// connects here. Nothing they send says who they are: the app takes the client's process id from
// Windows (GetNamedPipeClientProcessId) and walks its parents, each one older than its child, so a
// connection counts as a session's only when that chain reaches the very process the app started
// in the session's terminal.
//
// Node can neither set a pipe's security nor ask for the client's process id, so a PowerShell kept
// running for the purpose holds the pipe. It compiles a small C# class once, then:
//   - creates the pipe with FILE_FLAG_FIRST_PIPE_INSTANCE (if something else already holds that
//     name, it fails and agy sessions don't start), an ACL that lets in only this Windows user, and
//     PIPE_REJECT_REMOTE_CLIENTS;
//   - says, on its standard output, one line per event:
//       S ok | S fail <what> <error>      started, or not
//       O <conn> <image> <cmdline> <pid> <parent> …
//                                         a client connected: its program and command line (base64,
//                                         "-" if they can't be read) and its chain ("-" if unknown)
//       L <conn> <base64>                 a line it sent (without the newline)
//       C <conn>                          it's gone
//       X <what> <error>                  something went wrong (logged)
//   - takes, on its standard input:
//       W <conn> <base64>                 send this line to it
//       E <conn>                          close it, once what was sent has been read

const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { POWERSHELL } = require('./system-paths');

const SOURCE = String.raw`
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class CcsAgyBroker {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern SafePipeHandle CreateNamedPipeW(string name, uint openMode, uint pipeMode, uint maxInstances, uint outBuf, uint inBuf, uint timeout, IntPtr sa);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint pid);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint revision, out IntPtr sd, IntPtr size);
  [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr h, ref PE e);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr h, ref PE e);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long c, out long e, out long k, out long u);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageNameW(IntPtr h, int flags, System.Text.StringBuilder name, ref int size);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, IntPtr buf, int len, out int ret);
  [StructLayout(LayoutKind.Sequential)] struct SA { public int nLength; public IntPtr sd; public int inherit; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct PE {
    public uint dwSize; public uint cntUsage; public uint pid; public IntPtr heap; public uint module; public uint threads;
    public uint ppid; public int prio; public uint flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string exe;
  }

  class Conn { public NamedPipeServerStream ps; public BlockingCollection<byte[]> outq = new BlockingCollection<byte[]>(); }

  const int MAX_LINE = 1 << 20;
  static string name;
  static IntPtr sa;
  static readonly object outLock = new object();
  static readonly Dictionary<int, Conn> conns = new Dictionary<int, Conn>();
  static int seq = 0;

  static void Emit(string s) { lock (outLock) { Console.Out.Write(s + "\n"); Console.Out.Flush(); } }

  static SafePipeHandle Create(bool first) {
    // PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED, and the first time FILE_FLAG_FIRST_PIPE_INSTANCE;
    // byte mode, blocking, PIPE_REJECT_REMOTE_CLIENTS.
    uint open = 0x3u | 0x40000000u | (first ? 0x80000u : 0u);
    return CreateNamedPipeW(name, open, 0x8u, 255, 65536, 65536, 0, sa);
  }

  public static void Start(string pipeName) {
    name = pipeName;
    string sid = WindowsIdentity.GetCurrent().User.Value;
    IntPtr sd;
    // Protected DACL: generic all for this user, nobody else.
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW("D:P(A;;GA;;;" + sid + ")", 1, out sd, IntPtr.Zero)) {
      Emit("S fail sd " + Marshal.GetLastWin32Error()); return;
    }
    SA a = new SA(); a.nLength = Marshal.SizeOf(typeof(SA)); a.sd = sd; a.inherit = 0;
    sa = Marshal.AllocHGlobal(a.nLength);
    Marshal.StructureToPtr(a, sa, false);
    SafePipeHandle h = Create(true);
    if (h.IsInvalid) { Emit("S fail create " + Marshal.GetLastWin32Error()); return; }
    Emit("S ok");
    Thread t = new Thread(() => Accept(h)); t.IsBackground = true; t.Start();
  }

  static SafePipeHandle Next() {
    while (true) {
      SafePipeHandle h = Create(false);
      if (!h.IsInvalid) return h;
      Emit("X create " + Marshal.GetLastWin32Error());
      Thread.Sleep(1000);
    }
  }

  static void Accept(SafePipeHandle h) {
    while (true) {
      NamedPipeServerStream ps = null;
      try {
        ps = new NamedPipeServerStream(PipeDirection.InOut, true, false, h);
        ps.WaitForConnection();
      } catch (Exception e) {
        Emit("X accept " + e.GetType().Name);
        if (ps != null) { try { ps.Dispose(); } catch { } }
        Thread.Sleep(200);
        h = Next();
        continue;
      }
      uint pid = 0;
      bool known = GetNamedPipeClientProcessId(h, out pid) && pid > 0;
      string chain = known ? Chain(pid) : "-";
      string who = known ? B64(Image(pid)) + " " + B64(CommandLine(pid)) : "- -";
      int id = Interlocked.Increment(ref seq);
      Conn c = new Conn(); c.ps = ps;
      lock (conns) conns[id] = c;
      Emit("O " + id + " " + who + " " + chain);
      Thread r = new Thread(() => Read(id, c)); r.IsBackground = true; r.Start();
      Thread w = new Thread(() => Writer(id, c)); w.IsBackground = true; w.Start();
      h = Next();
    }
  }

  static void Read(int id, Conn c) {
    byte[] buf = new byte[65536];
    MemoryStream line = new MemoryStream();
    try {
      while (true) {
        int n = c.ps.Read(buf, 0, buf.Length);
        if (n <= 0) break;
        int start = 0;
        for (int i = 0; i < n; i++) {
          if (buf[i] != 10) continue;
          line.Write(buf, start, i - start);
          Emit("L " + id + " " + Convert.ToBase64String(line.ToArray()));
          line.SetLength(0);
          start = i + 1;
        }
        line.Write(buf, start, n - start);
        if (line.Length > MAX_LINE) break;
      }
    } catch (Exception) { }
    Drop(id);
  }

  // One writer per connection, so a client that doesn't read holds up nobody else.
  static void Writer(int id, Conn c) {
    try {
      foreach (byte[] d in c.outq.GetConsumingEnumerable()) {
        if (d == null) { try { c.ps.WaitForPipeDrain(); } catch { } break; }
        c.ps.Write(d, 0, d.Length);
        c.ps.Flush();
      }
    } catch (Exception) { }
    Drop(id);
  }

  static void Drop(int id) {
    Conn c = null;
    lock (conns) { if (conns.TryGetValue(id, out c)) conns.Remove(id); }
    if (c == null) return;
    try { c.outq.CompleteAdding(); } catch { }
    try { c.ps.Dispose(); } catch { }
    Emit("C " + id);
  }

  public static void Write(int id, string b64) {
    Conn c;
    lock (conns) { if (!conns.TryGetValue(id, out c)) return; }
    byte[] d;
    try { d = Convert.FromBase64String(b64); } catch { return; }
    byte[] all = new byte[d.Length + 1];
    Buffer.BlockCopy(d, 0, all, 0, d.Length);
    all[d.Length] = 10;
    try { c.outq.Add(all); } catch { }
  }

  public static void Close(int id) {
    Conn c;
    lock (conns) { if (!conns.TryGetValue(id, out c)) return; }
    try { c.outq.Add(null); } catch { }
  }

  static string B64(string s) { return s == null ? "-" : Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(s)); }

  // The client's program, from Windows.
  static string Image(uint pid) {
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) return null;
    try {
      var sb = new System.Text.StringBuilder(1024); int size = sb.Capacity;
      return QueryFullProcessImageNameW(h, 0, sb, ref size) ? sb.ToString(0, size) : null;
    } finally { CloseHandle(h); }
  }

  // Its command line (ProcessCommandLineInformation: a UNICODE_STRING, then the text).
  static string CommandLine(uint pid) {
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) return null;
    IntPtr buf = Marshal.AllocHGlobal(65536);
    try {
      int ret;
      if (NtQueryInformationProcess(h, 60, buf, 65536, out ret) != 0) return null;
      int len = Marshal.ReadInt16(buf) & 0xFFFF;
      IntPtr text = Marshal.ReadIntPtr(buf, IntPtr.Size);
      return text == IntPtr.Zero ? null : Marshal.PtrToStringUni(text, len / 2);
    } finally { Marshal.FreeHGlobal(buf); CloseHandle(h); }
  }

  static long Started(uint pid) {
    IntPtr h = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
    if (h == IntPtr.Zero) return -1;
    try { long cr, e, k, u; return GetProcessTimes(h, out cr, out e, out k, out u) ? cr : -1; } finally { CloseHandle(h); }
  }

  // The client and its parents, the client first. Strict: a link only counts when both start times
  // are known and the parent started before its child, so a reused process id never joins the chain.
  static string Chain(uint pid) {
    var parent = new Dictionary<uint, uint>();
    IntPtr snap = CreateToolhelp32Snapshot(2, 0);
    if (snap == new IntPtr(-1)) return "-";
    try {
      PE e = new PE(); e.dwSize = (uint)Marshal.SizeOf(typeof(PE));
      if (Process32FirstW(snap, ref e)) do { parent[e.pid] = e.ppid; } while (Process32NextW(snap, ref e));
    } finally { CloseHandle(snap); }
    var chain = new List<string>();
    var seen = new HashSet<uint>();
    uint p = pid;
    long born = Started(p);
    while (chain.Count < 64 && seen.Add(p)) {
      chain.Add(p.ToString());
      if (born < 0) break;
      uint up;
      if (!parent.TryGetValue(p, out up) || up == 0) break;
      long upBorn = Started(up);
      if (upBorn < 0 || upBorn >= born) break;
      p = up; born = upBorn;
    }
    return String.Join(" ", chain.ToArray());
  }
}
`;

const SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  `Add-Type -ReferencedAssemblies System.Core -TypeDefinition @'\n${SOURCE}\n'@`,
  '[CcsAgyBroker]::Start($env:CCS_AGY_PIPE)',
  'while ($null -ne ($l = [Console]::In.ReadLine())) {',
  '  $p = $l.Split(" ")',
  '  if ($p.Length -ge 3 -and $p[0] -eq "W") { [CcsAgyBroker]::Write([int]$p[1], $p[2]) }',
  '  elseif ($p.Length -ge 2 -and $p[0] -eq "E") { [CcsAgyBroker]::Close([int]$p[1]) }',
  '}',
].join('\n');

const NAME_RX = /^\\\\\.\\pipe\\cc-sessions-agy(-[0-9a-f]{12})?$/;

class AgyBroker extends EventEmitter {
  /** `pipe`: the full name, \\.\pipe\cc-sessions-agy (or with a suffix, for tests: see agy.js). */
  constructor({ pipe, powershell = POWERSHELL }) {
    super();
    if (!NAME_RX.test(pipe)) throw new Error(`bad pipe name: ${pipe}`);
    this.pipe = pipe;
    this.powershell = powershell;
    this.proc = null;
    this.ready = null; // a promise: true once the pipe is ours, false if it can't be
    this.buf = '';
  }

  start() {
    if (this.ready) return this.ready;
    let settle;
    this.ready = new Promise((r) => { settle = r; });
    const proc = spawn(this.powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, CCS_AGY_PIPE: this.pipe },
    });
    this.proc = proc;
    const timer = setTimeout(() => { console.error('[agy] the pipe did not start in time'); settle(false); }, 30000);
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      this.buf += chunk;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).replace(/\r$/, '');
        this.buf = this.buf.slice(i + 1);
        this.onLine(line, (ok) => { clearTimeout(timer); settle(ok); });
      }
    });
    let err = '';
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => { if (err.length < 4000) err += d; });
    const gone = () => {
      if (this.proc !== proc) return;
      this.proc = null;
      clearTimeout(timer);
      settle(false);
      if (err.trim()) console.error('[agy] the pipe helper stopped:', err.trim().slice(0, 1000));
      this.emit('down');
    };
    proc.on('exit', gone);
    proc.on('error', gone);
    proc.stdin.on('error', () => {});
    return this.ready;
  }

  onLine(line, started) {
    const sp = line.indexOf(' ');
    const kind = sp < 0 ? line : line.slice(0, sp);
    const rest = sp < 0 ? '' : line.slice(sp + 1);
    if (kind === 'S') {
      if (rest !== 'ok') console.error(`[agy] the pipe ${this.pipe} could not be created (${rest}): agy sessions will not start`);
      started(rest === 'ok');
      return;
    }
    if (kind === 'X') { console.warn('[agy] pipe:', rest); return; }
    const parts = rest.split(' ');
    const conn = Number(parts[0]);
    if (!Number.isInteger(conn) || conn <= 0) return;
    if (kind === 'O') {
      const text = (b) => { if (!b || b === '-') return null; try { return Buffer.from(b, 'base64').toString('utf8'); } catch { return null; } };
      const client = { image: text(parts[1]), cmdline: text(parts[2]) };
      const pids = parts[3] === '-' ? null : parts.slice(3).map(Number).filter((n) => Number.isInteger(n) && n > 0);
      this.emit('open', conn, pids && pids.length ? pids : null, client);
    } else if (kind === 'L') {
      let text = null;
      try { text = Buffer.from(parts[1] || '', 'base64').toString('utf8'); } catch { /* bad line */ }
      if (text !== null) this.emit('line', conn, text);
    } else if (kind === 'C') {
      this.emit('close', conn);
    }
  }

  send(conn, text) {
    if (!this.proc || !Number.isInteger(conn)) return;
    this.proc.stdin.write(`W ${conn} ${Buffer.from(String(text), 'utf8').toString('base64')}\n`);
  }

  /** Closes it once what was sent has been read. */
  end(conn) {
    if (!this.proc || !Number.isInteger(conn)) return;
    this.proc.stdin.write(`E ${conn}\n`);
  }

  stop() {
    const proc = this.proc;
    this.proc = null;
    if (proc) { try { proc.kill(); } catch { /* gone */ } }
  }
}

module.exports = { AgyBroker, NAME_RX };
