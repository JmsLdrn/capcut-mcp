// capcut_server_info: what code the server process loaded at startup, whether it matches its git commit, and
// whether the disk has moved on since. The stale-code and commit checks run on temp copies of src/ (some in a
// throwaway git repository); the end-to-end test starts a fresh server.js over stdio with CAPCUT_DRAFTS_DIR
// pointing at an empty temp folder, so no real draft is ever opened.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-mcp-serverinfo-'));
const DRAFTS = path.join(TMP, 'drafts'); fs.mkdirSync(DRAFTS);
const WORK = path.join(TMP, 'work'); fs.mkdirSync(WORK);
process.env.CAPCUT_DRAFTS_DIR = DRAFTS;
process.env.CAPCUT_TEMPLATE_DRAFT = 'tpl-none';
const { STARTUP, ROOT, SRC_FILES, collectStartupInfo, serverInfo, normalizeEol } = await import('../src/server-info.js');

after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');
const shaFile = file => sha(fs.readFileSync(file));
const shaNorm = buf => sha(Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1'));
const gitIn = (root, args) => execFileSync('git', ['-C', root, ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
const gitOut = args => gitIn(ROOT, args).toString('utf8').trim();

// a throwaway copy of the source files, outside any git repository
function fakeRoot(name, body = f => `// ${f} v1\n`) {
  const root = path.join(WORK, name);
  for (const f of SRC_FILES) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), body(f)); }
  return root;
}
// the same, committed (LF) in its own git repository, with line-ending conversion off so the test controls the bytes
function fakeRepo(name) {
  const root = fakeRoot(name, f => `// ${f}\nline two\nline three\n`);
  gitIn(root, ['init', '-q']);
  gitIn(root, ['config', 'core.autocrlf', 'false']);
  gitIn(root, ['add', '.']);
  gitIn(root, ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'v1']);
  return root;
}

test('CRLF -> LF normalization: same text with either line ending gets the same normalized hash', () => {
  const lf = Buffer.from('a\nb\n'), crlf = Buffer.from('a\r\nb\r\n');
  assert.notEqual(sha(lf), sha(crlf));
  assert.equal(sha(normalizeEol(crlf)), sha(lf));
  assert.equal(sha(normalizeEol(lf)), sha(lf));
  assert.deepEqual(normalizeEol(Buffer.from([0xff, 0x0d, 0x41, 0x0d, 0x0a])), Buffer.from([0xff, 0x0d, 0x41, 0x0a]), 'other bytes, and a lone CR, are kept');
});

test('startup snapshot hashes the src/core.js this process imported, raw and normalized, with pid and start time', () => {
  const core = fs.readFileSync(path.join(ROOT, 'src/core.js'));
  assert.equal(STARTUP.files['src/core.js'].sha256, sha(core));
  assert.equal(STARTUP.files['src/core.js'].normalizedSha256, shaNorm(core));
  for (const f of SRC_FILES) { assert.match(STARTUP.files[f].sha256, /^[0-9a-f]{64}$/, f); assert.match(STARTUP.files[f].normalizedSha256, /^[0-9a-f]{64}$/, f); }
  assert.equal(STARTUP.pid, process.pid);
  const started = Date.parse(STARTUP.processStartedAt), captured = Date.parse(STARTUP.capturedAt);
  assert.ok(started <= captured && captured <= Date.now(), 'process start <= capture <= now');
});

test('startup snapshot records the git commit and branch, and compares core.js with that commit', () => {
  assert.equal(STARTUP.git.available, true);
  const head = gitOut(['rev-parse', 'HEAD']);
  assert.equal(STARTUP.git.commit, head);
  const ref = gitOut(['rev-parse', '--abbrev-ref', 'HEAD']);
  assert.equal(STARTUP.git.branch, ref === 'HEAD' ? null : ref);
  const committed = gitIn(ROOT, ['show', `${head}:./src/core.js`]);
  assert.equal(STARTUP.commitCoreNormalizedSha256, shaNorm(committed));
  const same = shaNorm(fs.readFileSync(path.join(ROOT, 'src/core.js'))) === shaNorm(committed);
  assert.equal(STARTUP.coreMatchesCommit, same);
});

test('a CRLF checkout of the committed LF core.js matches the commit; the raw hash still shows the difference', () => {
  const root = fakeRepo('crlf');
  const corePath = path.join(root, 'src/core.js');
  const lf = fs.readFileSync(corePath);
  fs.writeFileSync(corePath, lf.toString('latin1').replace(/\n/g, '\r\n'), 'latin1'); // what core.autocrlf=true checks out
  const r = serverInfo(collectStartupInfo({ root }));
  assert.equal(r.loadedCoreSha256, shaFile(corePath), 'raw hash kept as the bytes on disk');
  assert.notEqual(r.loadedCoreSha256, sha(lf));
  assert.equal(r.loadedCoreNormalizedSha256, sha(lf));
  assert.equal(r.commitCoreNormalizedSha256, sha(lf));
  assert.equal(r.coreMatchesCommit, true);
  assert.match(r.commitNote, /same content as in commit/);
  assert.equal(r.loadedGit.commit, gitIn(root, ['rev-parse', 'HEAD']).toString().trim());
  assert.ok(r.loadedGit.branch, 'branch reported');
});

test('a core.js with uncommitted changes does not claim to match the commit', () => {
  const root = fakeRepo('edited-uncommitted');
  fs.appendFileSync(path.join(root, 'src/core.js'), 'a change that was never committed\n');
  const r = serverInfo(collectStartupInfo({ root }));
  assert.equal(r.coreMatchesCommit, false);
  assert.notEqual(r.loadedCoreNormalizedSha256, r.commitCoreNormalizedSha256);
  assert.match(r.commitNote, /does NOT match commit/);
  assert.equal(r.loadedGit.srcMatchesCommit, false);
});

test('result says the data is from startup and matches the disk while nothing changed', () => {
  const root = fakeRoot('unchanged');
  const r = serverInfo(collectStartupInfo({ root }));
  assert.match(r.note, /when it started/);
  assert.match(r.note, /NOT necessarily the code on disk now/);
  assert.equal(r.loadedCoreSha256, shaFile(path.join(root, 'src/core.js')));
  assert.equal(r.currentDisk.coreSha256, r.loadedCoreSha256);
  assert.equal(r.currentDisk.coreNormalizedSha256, r.loadedCoreNormalizedSha256);
  assert.equal(r.currentDisk.matchesLoaded, true);
  assert.deepEqual(r.currentDisk.changedSinceLoad, []);
  assert.equal(r.warning, undefined);
});

test('editing core.js after startup is reported as stale; the loaded hashes and the commit match do not move', () => {
  const root = fakeRepo('edited-after-start');
  const startup = collectStartupInfo({ root });
  const { sha256: loaded, normalizedSha256: loadedNorm } = startup.files['src/core.js'];
  fs.appendFileSync(path.join(root, 'src/core.js'), '// v2 (the fix)\n');
  const r = serverInfo(startup);
  assert.equal(r.loadedCoreSha256, loaded, 'still the code the process loaded');
  assert.equal(r.loadedCoreNormalizedSha256, loadedNorm);
  assert.equal(r.coreMatchesCommit, true, 'what was loaded did match the commit');
  assert.equal(r.currentDisk.coreSha256, shaFile(path.join(root, 'src/core.js')));
  assert.equal(r.currentDisk.coreMatchesCommit, false, 'the disk now differs from the commit');
  assert.equal(r.currentDisk.matchesLoaded, false);
  assert.deepEqual(r.currentDisk.changedSinceLoad, ['src/core.js']);
  assert.match(r.warning, /src\/core\.js changed on disk after this server started/);
  assert.match(r.warning, /Restart the MCP server/);
});

test('outside a git repository the git and commit fields are null, and no match is claimed', () => {
  const r = serverInfo(collectStartupInfo({ root: fakeRoot('nogit') }));
  assert.equal(r.loadedGit.available, false);
  assert.equal(r.loadedGit.commit, null);
  assert.equal(r.loadedGit.branch, null);
  assert.equal(r.commitCoreNormalizedSha256, null);
  assert.equal(r.coreMatchesCommit, null);
  assert.match(r.commitNote, /could not be compared/);
  assert.match(r.loadedCoreSha256, /^[0-9a-f]{64}$/, 'file hashes still work');
  assert.equal(r.currentDisk.git.commit, null);
  assert.equal(r.currentDisk.coreMatchesCommit, null);
});

test('capcut_server_info over stdio: listed with no arguments, answers for the spawned process', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath, args: [path.join(ROOT, 'src/server.js')],
    env: { ...process.env, CAPCUT_DRAFTS_DIR: DRAFTS, CAPCUT_TEMPLATE_DRAFT: 'tpl-none' }, stderr: 'pipe',
  });
  const client = new Client({ name: 'server-info-test', version: '0.0.0' });
  const before = Date.now();
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    const tool = tools.find(t => t.name === 'capcut_server_info');
    assert.ok(tool, 'tool is registered');
    assert.match(tool.description, /STARTED/);
    assert.match(tool.description, /coreMatchesCommit/);
    assert.deepEqual(Object.keys(tool.inputSchema.properties || {}), []);

    const res = await client.callTool({ name: 'capcut_server_info', arguments: {} });
    assert.ok(!res.isError, res.content?.[0]?.text);
    const r = JSON.parse(res.content[0].text);
    assert.equal(r.pid, transport.pid, 'pid of the server process, not of the test');
    assert.notEqual(r.pid, process.pid);
    assert.ok(Date.parse(r.processStartedAt) >= before - 1000, 'started by this test');
    const core = fs.readFileSync(path.join(ROOT, 'src/core.js'));
    assert.equal(r.loadedCoreSha256, sha(core));
    assert.equal(r.loadedCoreNormalizedSha256, shaNorm(core));
    const head = gitOut(['rev-parse', 'HEAD']);
    assert.equal(r.loadedGit.commit, head);
    assert.equal(r.commitCoreNormalizedSha256, shaNorm(gitIn(ROOT, ['show', `${head}:./src/core.js`])));
    assert.equal(r.coreMatchesCommit, r.loadedCoreNormalizedSha256 === r.commitCoreNormalizedSha256);
    assert.equal(r.currentDisk.matchesLoaded, true);
    assert.deepEqual(fs.readdirSync(DRAFTS), [], 'the server created nothing in the drafts folder');
  } finally { await client.close(); }
});
