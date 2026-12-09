// Which code this MCP server process is running. A Node process reads its modules once, at startup, so a
// server started before an edit keeps running the old code even after the file on disk (and the tests) moved on.
// STARTUP is captured when this module is first evaluated, i.e. while the server starts: core.js is imported
// below, so it has already been read and evaluated by then, and the hashes are taken right after.
import './core.js';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// the modules the server is made of; src/core.js holds all the draft-editing logic
export const SRC_FILES = ['src/core.js', 'src/session.js', 'src/server.js', 'src/server-info.js'];
export const CORE = 'src/core.js';

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
// CRLF -> LF on the raw bytes (latin1 maps each byte to one char and back), so a checkout with
// core.autocrlf=true hashes the same as the LF blob stored in git
export const normalizeEol = buf => Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
export const hashBuf = buf => buf == null ? { sha256: null, normalizedSha256: null } : { sha256: sha256(buf), normalizedSha256: sha256(normalizeEol(buf)) };
const read = file => { try { return fs.readFileSync(file); } catch { return null; } };
const hashFiles = (root, files) => Object.fromEntries(files.map(f => [f, hashBuf(read(path.join(root, f)))]));

// git output (string, or Buffer with raw:true), or null when git or the repository is not available
const git = (root, args, { raw = false } = {}) => {
  try {
    const out = execFileSync('git', ['-C', root, ...args], { timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
    return raw ? out : out.toString('utf8').trim();
  } catch { return null; }
};
export function gitState(root, files) {
  const commit = git(root, ['rev-parse', 'HEAD']);
  if (!commit) return { available: false, commit: null, branch: null, detached: null, srcMatchesCommit: null };
  const ref = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const status = git(root, ['status', '--porcelain', '--', ...files]);
  return { available: true, commit, branch: ref && ref !== 'HEAD' ? ref : null, detached: ref === 'HEAD', srcMatchesCommit: status == null ? null : status === '' };
}
// normalized SHA-256 of `file` as stored in `commit` (git show), or null if it can't be read
export function commitNormalizedSha256(root, commit, file) {
  if (!commit) return null;
  const blob = git(root, ['show', `${commit}:./${file}`], { raw: true });
  return blob == null ? null : sha256(normalizeEol(blob));
}
// true only when both hashes exist and are equal; null when there is nothing to compare against
export const sameHash = (a, b) => (a == null || b == null) ? null : a === b;

// what the process loaded, taken once at startup
export function collectStartupInfo({ root = ROOT, files = SRC_FILES, now = new Date() } = {}) {
  const g = gitState(root, files);
  const hashes = hashFiles(root, files);
  const commitCore = commitNormalizedSha256(root, g.commit, CORE);
  return {
    pid: process.pid,
    ppid: process.ppid,
    node: process.version,
    processStartedAt: new Date(performance.timeOrigin).toISOString(),
    capturedAt: now.toISOString(),
    root,
    files: hashes,
    git: g,
    commitCoreNormalizedSha256: commitCore,
    coreMatchesCommit: sameHash(hashes[CORE]?.normalizedSha256 ?? null, commitCore),
  };
}

export const STARTUP = collectStartupInfo();

// tool result: the startup snapshot, plus a fresh look at the disk so a stale process is easy to spot
export function serverInfo(startup = STARTUP, { files = Object.keys(startup.files) } = {}) {
  const current = hashFiles(startup.root, files);
  const changed = files.filter(f => current[f].sha256 !== startup.files[f]?.sha256);
  const coreChanged = changed.includes(CORE);
  const loadedCore = startup.files[CORE] || hashBuf(null);
  const currentGit = gitState(startup.root, files);
  const currentCommitCore = commitNormalizedSha256(startup.root, currentGit.commit, CORE);
  const commitNote = startup.coreMatchesCommit === true
    ? `the loaded src/core.js has the same content as in commit ${startup.git.commit} (line endings ignored)`
    : startup.coreMatchesCommit === false
      ? `the loaded src/core.js does NOT match commit ${startup.git.commit}: it had changes that were not committed`
      : 'the loaded src/core.js could not be compared with a commit (git or the file in the commit was not available)';
  return {
    note: 'loaded* is a snapshot of the src files, read from disk by this process when it started (right after its modules were imported); it is not a read of the code held in Node\'s memory, and there is a small theoretical window between the import and the snapshot in which a write to a file would not be reflected. The snapshot is the reference for spotting a stale server: Node does not reload modules, so what this process runs is NOT necessarily the code on disk now, and edits or commits made after processStartedAt only take effect after the server restarts. currentDisk is read now, for comparison only.',
    pid: startup.pid, ppid: startup.ppid, node: startup.node,
    processStartedAt: startup.processStartedAt,
    loadedAt: startup.capturedAt,
    loadedCoreSha256: loadedCore.sha256,
    loadedCoreNormalizedSha256: loadedCore.normalizedSha256,
    commitCoreNormalizedSha256: startup.commitCoreNormalizedSha256,
    coreMatchesCommit: startup.coreMatchesCommit,
    commitNote,
    hashNote: 'sha256 = the bytes of the file as read; normalizedSha256 = the same bytes with CRLF turned into LF, so it can be compared with git, which stores LF while a Windows checkout (core.autocrlf) has CRLF. commitCoreNormalizedSha256 is src/core.js from `git show <loadedGit.commit>`, normalized the same way.',
    loadedFiles: startup.files,
    loadedGit: startup.git,
    currentDisk: {
      checkedAt: new Date().toISOString(),
      coreSha256: current[CORE]?.sha256 ?? null,
      coreNormalizedSha256: current[CORE]?.normalizedSha256 ?? null,
      files: current,
      git: currentGit,
      commitCoreNormalizedSha256: currentCommitCore,
      coreMatchesCommit: sameHash(current[CORE]?.normalizedSha256 ?? null, currentCommitCore),
      matchesLoaded: changed.length === 0,
      changedSinceLoad: changed,
    },
    ...(changed.length ? { warning: `${changed.join(', ')} changed on disk after this server started${coreChanged ? ' (including the draft-editing logic in src/core.js)' : ''}; this process still runs the code it loaded. Restart the MCP server to load the current code.` } : {}),
  };
}
