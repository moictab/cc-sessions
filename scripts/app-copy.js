'use strict';
// The copy of CC Sessions that runs day to day: one exported commit, without .git, in a folder of its
// own (for example C:\Users\me\cc-sessions-app), so that what runs is a commit somebody approved and
// not whatever the working repo has at the moment. Its node_modules is copied once, from the repo,
// when the copy is made, and is never touched by an update. A change of dependencies is refused:
// it goes through a review of its own.
//
//   node scripts\app-copy.js --create <sha> <folder>    from the repo: makes the copy (node_modules too)
//   node <copy>\scripts\app-copy.js <sha> [--repo <dir>]  updates that copy to <sha>; run the copy's own
//                                                          script, so the version that runs is the approved one
//   node <copy>\scripts\app-copy.js --check [--repo <dir>] says whether the copy is still exactly its COMMIT
//
// The commit is read from the repo with git, but git is not trusted with the result: the script
// checks that the commit's object hashes to <sha>, that every file's content hashes to its blob id,
// and that the trees rebuilt from those hash to the commit's tree. A repo whose .git was tampered
// with (attributes, replaced objects, config) cannot make it write anything but that commit. No git
// checkout, no archive filters, no hooks: only `git cat-file` and `git ls-tree`.
//
// The copy holds the commit's files, node_modules, COMMIT (the full sha, which the weekly drift check
// reads) and SOURCE (the repo it came from). An update writes the new files beside the old ones
// first, then swaps them; restart CC Sessions afterwards.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');

const GIT = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd', 'git.exe');
const KEEP = new Set(['node_modules', 'COMMIT', 'SOURCE']);
const MODES = new Set(['100644', '100755']);
const MAX_FILES = 2000;
const RESERVED = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(\..*)?$/i;

function die(msg) {
  console.error(`app-copy: ${msg}`);
  process.exit(1);
}

// A git without the caller's GIT_* variables (GIT_DIR, GIT_OBJECT_DIRECTORY… could point it elsewhere)
// and without anything from the repo's config that runs a program.
function git(repo, args, input) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^GIT_/i.test(k)) delete env[k];
  const r = spawnSync(GIT, ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=NUL', '-C', repo, ...args], {
    input, env, maxBuffer: 512 * 1024 * 1024, windowsHide: true,
  });
  if (r.error) die(`git could not run: ${r.error.message}`);
  if (r.status !== 0) die(`git ${args[0]} failed: ${String(r.stderr).trim().slice(0, 300)}`);
  return r.stdout;
}

const sha1 = (type, body) => crypto.createHash('sha1').update(`${type} ${body.length}\0`).update(body).digest('hex');

/** Everything in commit `sha`, checked: { tree, files: [{ path, mode, id, data }] }. */
function readCommit(repo, sha) {
  const commit = git(repo, ['cat-file', 'commit', sha]);
  if (sha1('commit', commit) !== sha) die(`the commit read from ${repo} does not hash to ${sha}`);
  const m = /^tree ([0-9a-f]{40})\n/.exec(commit.toString('utf8'));
  if (!m) die('the commit has no tree');
  const tree = m[1];

  const list = git(repo, ['ls-tree', '-r', '-z', '--full-tree', sha]).toString('utf8').split('\0').filter(Boolean);
  if (list.length > MAX_FILES) die(`more than ${MAX_FILES} files`);
  const files = list.map((line) => {
    const t = /^(\d{6}) (\w+) ([0-9a-f]{40})\t(.+)$/.exec(line);
    if (!t) die(`unexpected ls-tree line: ${line.slice(0, 120)}`);
    const [, mode, type, id, p] = t;
    if (type !== 'blob' || !MODES.has(mode)) die(`${p}: only plain files are allowed (${mode} ${type})`);
    const segs = p.split('/');
    if (segs.some((s) => !s || s === '.' || s === '..' || /[\\:*?"<>|\x00-\x1f]/.test(s) || s.toLowerCase() === '.git')) die(`unsafe path: ${p}`);
    // What Windows would write somewhere else, or not at all: reserved device names (with or without
    // an extension) and names ending in a dot or a space (it drops them).
    if (segs.some((s) => RESERVED.test(s) || /[. ]$/.test(s))) die(`a name Windows can't write as is: ${p}`);
    if (segs.length === 1 && [...KEEP].some((k) => k.toLowerCase() === segs[0].toLowerCase())) die(`the commit has a file named ${p}`);
    if (segs[0].toLowerCase() === 'node_modules' || segs[0].toLowerCase().startsWith('.staging-')) die(`the commit has ${p}`);
    return { path: p, mode, id };
  });
  // Two paths that only differ in case would be one file on Windows.
  const seen = new Set();
  for (const f of files) {
    const k = f.path.toLowerCase();
    if (seen.has(k)) die(`two paths that only differ in case: ${f.path}`);
    seen.add(k);
  }
  const dirs = new Map();
  for (const f of files) {
    const segs = f.path.split('/');
    for (let i = 1; i < segs.length; i++) {
      const d = segs.slice(0, i).join('/');
      const was = dirs.get(d.toLowerCase());
      if (was !== undefined && was !== d) die(`two folders that only differ in case: ${was}, ${d}`);
      dirs.set(d.toLowerCase(), d);
    }
  }
  for (const d of dirs.keys()) if (seen.has(d)) die(`a file and a folder with the same name: ${d}`);

  // Contents, all in one go, each checked against its blob id.
  const out = git(repo, ['cat-file', '--batch'], files.map((f) => f.id).join('\n') + '\n');
  let at = 0;
  for (const f of files) {
    const nl = out.indexOf(0x0a, at);
    const head = out.slice(at, nl).toString('utf8').split(' ');
    if (head[0] !== f.id || head[1] !== 'blob') die(`git gave back something else for ${f.path}`);
    const size = Number(head[2]);
    f.data = out.slice(nl + 1, nl + 1 + size);
    at = nl + 1 + size + 1;
    if (sha1('blob', f.data) !== f.id) die(`${f.path} does not hash to its blob id`);
  }

  // The trees, rebuilt from the paths, modes and ids: they must give the commit's tree.
  if (treeOf(files) !== tree) die("the files listed do not make up the commit's tree");
  return { tree, files };
}

function treeOf(files) {
  const root = new Map();
  for (const f of files) {
    const segs = f.path.split('/');
    let dir = root;
    for (const s of segs.slice(0, -1)) {
      if (!dir.has(s)) dir.set(s, new Map());
      dir = dir.get(s);
      if (!(dir instanceof Map)) die(`${f.path}: a file and a folder with the same name`);
    }
    dir.set(segs[segs.length - 1], f);
  }
  const hash = (dir) => {
    // Git's order: by name, as bytes, with a folder's name taken as if it ended in "/".
    const names = [...dir.keys()].sort((a, b) => Buffer.compare(
      Buffer.from(dir.get(a) instanceof Map ? a + '/' : a), Buffer.from(dir.get(b) instanceof Map ? b + '/' : b)));
    const parts = names.map((n) => {
      const e = dir.get(n);
      const id = e instanceof Map ? hash(e) : e.id;
      return Buffer.concat([Buffer.from(`${e instanceof Map ? '40000' : e.mode} ${n}\0`), Buffer.from(id, 'hex')]);
    });
    return sha1('tree', Buffer.concat(parts));
  };
  return hash(root);
}

const blobIdOf = (file) => { try { return sha1('blob', fs.readFileSync(file)); } catch { return null; } };

/**
 * Whether the package-lock.json on disk says the same as the commit's: as JSON, since a working tree
 * may have it with CRLF line ends (core.autocrlf) where the commit has LF.
 */
function sameLock(file, blob) {
  let disk;
  try { disk = fs.readFileSync(file, 'utf8'); } catch { return false; }
  try { return JSON.stringify(JSON.parse(disk)) === JSON.stringify(JSON.parse(blob.toString('utf8'))); } catch { return false; }
}

function writeFiles(dir, files) {
  for (const f of files) {
    const target = path.join(dir, ...f.path.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, f.data);
  }
}

/** The copy as it is, against `files`: what differs, what's missing, what's extra (not counting KEEP). */
function compare(copy, files) {
  const want = new Map(files.map((f) => [f.path.toLowerCase(), f]));
  const differ = [];
  const missing = [];
  for (const f of files) {
    const id = blobIdOf(path.join(copy, ...f.path.split('/')));
    if (id === null) missing.push(f.path);
    else if (id !== f.id) differ.push(f.path);
  }
  const extra = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (!rel && KEEP.has(e.name)) continue;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else if (!want.has(r.toLowerCase())) extra.push(r);
    }
  };
  walk(copy, '');
  return { differ, missing, extra };
}

function argValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function checkSha(sha) {
  if (!/^[0-9a-f]{40}$/.test(sha || '')) die('give the full commit sha (40 hex characters)');
  return sha;
}

function create(sha, dest) {
  const repo = path.resolve(__dirname, '..');
  if (!dest || !path.isAbsolute(dest)) die('give the folder for the copy, as an absolute path');
  if (fs.existsSync(dest) && fs.readdirSync(dest).length) die(`${dest} already exists and is not empty`);
  const { files } = readCommit(repo, sha);
  const nm = path.join(repo, 'node_modules');
  if (!fs.existsSync(path.join(nm, 'electron'))) die(`${nm} has no electron: run npm ci in the repo first`);
  const lock = files.find((f) => f.path === 'package-lock.json');
  if (!lock || !sameLock(path.join(repo, 'package-lock.json'), lock.data)) {
    die("the repo's package-lock.json is not the commit's: its node_modules may not be the one that commit needs");
  }
  fs.mkdirSync(dest, { recursive: true });
  writeFiles(dest, files);
  console.log(`app-copy: ${files.length} files written; copying node_modules…`);
  fs.cpSync(nm, path.join(dest, 'node_modules'), { recursive: true, verbatimSymlinks: true });
  fs.writeFileSync(path.join(dest, 'SOURCE'), repo + '\n');
  fs.writeFileSync(path.join(dest, 'COMMIT'), sha + '\n');
  const c = compare(dest, files);
  if (c.differ.length || c.missing.length || c.extra.length) die(`the copy does not match ${sha}: ${JSON.stringify(c)}`);
  console.log(`app-copy: ${dest} is now ${sha}.`);
  console.log(`Start it once from there (the Start menu shortcut follows): "${path.join(dest, 'node_modules', 'electron', 'dist', 'electron.exe')}" "${dest}"`);
}

function sourceOf(copy, args) {
  const given = argValue(args, '--repo');
  if (given) return path.resolve(given);
  try { return fs.readFileSync(path.join(copy, 'SOURCE'), 'utf8').trim(); } catch { return path.join(os.homedir(), 'repos', 'cc-sessions'); }
}

function update(sha, args) {
  const copy = path.resolve(__dirname, '..');
  const current = (() => { try { return fs.readFileSync(path.join(copy, 'COMMIT'), 'utf8').trim(); } catch { return ''; } })();
  if (!current) die(`${copy} has no COMMIT: is this the copy? (to make one, use --create from the repo)`);
  if (!fs.existsSync(path.join(copy, 'node_modules'))) die(`${copy} has no node_modules`);
  const repo = sourceOf(copy, args);
  const { files } = readCommit(repo, sha);
  const lock = files.find((f) => f.path === 'package-lock.json');
  if (!lock || !sameLock(path.join(copy, 'package-lock.json'), lock.data)) {
    die(`package-lock.json changes in ${sha.slice(0, 7)}: the dependencies change, and that needs a review of its own. Nothing was changed.`);
  }
  if (current === sha) {
    const c = compare(copy, files);
    if (!c.differ.length && !c.missing.length && !c.extra.length) { console.log(`app-copy: ${copy} is already ${sha}.`); return; }
  }
  const staging = path.join(copy, `.staging-${sha.slice(0, 12)}`);
  fs.rmSync(staging, { recursive: true, force: true });
  writeFiles(staging, files);
  // The swap: out with everything but node_modules, COMMIT and SOURCE; in with the new files.
  for (const e of fs.readdirSync(copy)) {
    if (KEEP.has(e) || e === path.basename(staging)) continue;
    fs.rmSync(path.join(copy, e), { recursive: true, force: true });
  }
  for (const e of fs.readdirSync(staging)) fs.renameSync(path.join(staging, e), path.join(copy, e));
  fs.rmSync(staging, { recursive: true, force: true });
  fs.writeFileSync(path.join(copy, 'COMMIT'), sha + '\n');
  const c = compare(copy, files);
  if (c.differ.length || c.missing.length || c.extra.length) die(`after the update the copy does not match ${sha}: ${JSON.stringify(c)}`);
  console.log(`app-copy: ${copy} went from ${current.slice(0, 7)} to ${sha.slice(0, 7)} (${files.length} files). Restart CC Sessions now.`);
}

function check(args) {
  const copy = path.resolve(__dirname, '..');
  let sha;
  try { sha = fs.readFileSync(path.join(copy, 'COMMIT'), 'utf8').trim(); } catch { die(`${copy} has no COMMIT`); }
  checkSha(sha);
  const { files } = readCommit(sourceOf(copy, args), sha);
  const c = compare(copy, files);
  if (c.differ.length || c.missing.length || c.extra.length) {
    console.log(`app-copy: ${copy} does NOT match ${sha}: ${JSON.stringify(c)}`);
    process.exit(2);
  }
  console.log(`app-copy: ${copy} matches ${sha} (${files.length} files; node_modules not checked).`);
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === '--create') create(checkSha(args[1]), args[2]);
  else if (args[0] === '--check') check(args);
  else if (args[0] && !args[0].startsWith('--')) update(checkSha(args[0]), args);
  else die('usage: --create <sha> <folder> | <sha> [--repo <dir>] | --check [--repo <dir>]');
}

module.exports = { readCommit, treeOf, compare };
