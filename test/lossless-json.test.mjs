// Lossless JSON: CapCut's int64 ids (draft_meta_info.json tm_draft_cloud_*) must survive read + rewrite exactly.
// Synthetic drafts only: CAPCUT_DRAFTS_DIR points at a fresh temp folder, so the real CapCut drafts folder is never touched.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-mcp-lossless-'));
process.env.CAPCUT_DRAFTS_DIR = TMP;
process.env.CAPCUT_TEMPLATE_DRAFT = 'tpl-none';
const { DRAFTS_DIR, CapCutDraft, cloneDraft, parseJson, cloneJson } = await import('../src/core.js');
const { SessionStore } = await import('../src/session.js');

// real values from a CapCut draft_meta_info.json; all three are above Number.MAX_SAFE_INTEGER
const ENTRY = '7712131147106353684', SPACE = '7424111026792842246', USER = '7424113862762415110';
const ROUNDED = ['7712131147106354000', '7424111026792842000', '7424113862762415000'];
const BIG_IN_CONTENT = '9223372036854775807'; // int64 max, placed in draft_content.json

const sha = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const read = f => fs.readFileSync(f, 'utf8');
const metaText = name => '{"cloud_draft_sync":false,"draft_fold_path":"C:/x/' + name + '","draft_id":"OLD-ID","draft_name":"' + name + '",'
  + '"draft_root_path":"C:/x","draft_timeline_materials_size":46806107,"tm_draft_cloud_completed":"1795620458000",'
  + `"tm_draft_cloud_entry_id":${ENTRY},"tm_draft_cloud_modified":1795620333218855,"tm_draft_cloud_parent_entry_id":-1,`
  + `"tm_draft_cloud_space_id":${SPACE},"tm_draft_cloud_user_id":${USER},"tm_draft_create":1795611751231652,`
  + '"tm_draft_modified":1795620333218855,"tm_duration":37666666,"ratio":1.0}';
const TL = 'TL-1';
const contentText = '{"id":"' + TL + '","duration":5000000,"fps":30.0,"name":"n","materials":{"videos":[],"audios":[]},"tracks":[],'
  + `"big_test_id":${BIG_IN_CONTENT},"nested":{"list":[1,${BIG_IN_CONTENT},-${BIG_IN_CONTENT}]}}`;

// a draft folder with draft_content.json, its Timelines/<id>/ copy and draft_meta_info.json, all written as raw text
function writeDraft(name) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(path.join(dir, 'Timelines', TL), { recursive: true });
  fs.writeFileSync(path.join(dir, 'draft_content.json'), contentText);
  fs.writeFileSync(path.join(dir, 'Timelines', TL, 'draft_content.json'), contentText);
  fs.writeFileSync(path.join(dir, 'draft_meta_info.json'), metaText(name));
  return dir;
}
const assertIdsExact = (text, where) => {
  for (const [k, v] of [['tm_draft_cloud_entry_id', ENTRY], ['tm_draft_cloud_space_id', SPACE], ['tm_draft_cloud_user_id', USER]])
    assert.ok(text.includes(`"${k}":${v}`), `${where}: ${k} must stay ${v}`);
  for (const r of ROUNDED) assert.ok(!text.includes(r), `${where}: rounded value ${r} must not appear`);
};

before(() => assert.equal(path.resolve(DRAFTS_DIR), path.resolve(TMP), 'tests must run against the temp drafts dir'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

test('parseJson / cloneJson keep integers beyond 2^53 exact; everything else parses as JSON.parse does', () => {
  const src = '{"a":7712131147106353684,"neg":-9007199254740993,"edge":9007199254740993,"safe":9007199254740991,"m1":-1,'
    + '"s":"7712131147106353684","f":1.0,"g":4.9999995231628418,"e":1e3,"arr":[7424111026792842246,{"deep":7424113862762415110}]}';
  const o = parseJson(src);
  assert.ok(JSON.isRawJSON(o.a) && JSON.isRawJSON(o.neg) && JSON.isRawJSON(o.edge) && JSON.isRawJSON(o.arr[0]) && JSON.isRawJSON(o.arr[1].deep));
  assert.equal(typeof o.safe, 'number', 'safe integers stay plain numbers');
  assert.equal(o.m1, -1);
  assert.equal(o.s, '7712131147106353684', 'strings are untouched');
  const expected = '{"a":7712131147106353684,"neg":-9007199254740993,"edge":9007199254740993,"safe":9007199254740991,"m1":-1,'
    + '"s":"7712131147106353684","f":1,"g":4.999999523162842,"e":1000,"arr":[7424111026792842246,{"deep":7424113862762415110}]}';
  assert.equal(JSON.stringify(o), expected, 'big ints byte-exact; decimals written exactly as plain JSON.stringify would');
  assert.equal(JSON.stringify(cloneJson(o)), expected, 'cloneJson keeps them too');
  const c = cloneJson(o); c.arr[1].other = 1;
  assert.equal(o.arr[1].other, undefined, 'cloneJson is a deep copy');
  // the regression: plain JSON round-trip rounds
  assert.equal(JSON.stringify(JSON.parse(JSON.stringify(o))).includes('7712131147106354000'), true);
});

test('cloneDraft copies the tm_draft_cloud_* ids exactly and only changes the identity fields', () => {
  writeDraft('base-a');
  const r = cloneDraft('base-a', 'base-a-copy');
  const text = read(path.join(r.dir, 'draft_meta_info.json'));
  assertIdsExact(text, 'clone meta');
  const before = parseJson(metaText('base-a')), after = parseJson(text);
  const changed = Object.keys(after).filter(k => JSON.stringify(after[k]) !== JSON.stringify(before[k])).sort();
  assert.deepEqual(changed, ['draft_fold_path', 'draft_id', 'draft_name', 'draft_root_path', 'tm_draft_create', 'tm_draft_modified']);
  assert.equal(after.draft_name, 'base-a-copy');
  assert.notEqual(after.draft_id, 'OLD-ID');
  assert.deepEqual(Object.keys(after), Object.keys(before), 'same fields, same order');
  // draft_content.json is copied as-is (not rewritten) when empty is not set
  assert.equal(read(path.join(r.dir, 'draft_content.json')), contentText);
  // the base is untouched
  assert.equal(read(path.join(TMP, 'base-a', 'draft_meta_info.json')), metaText('base-a'));
});

test('cloneDraft with empty:true keeps big ints in draft_content.json and its Timelines copy', () => {
  writeDraft('base-b');
  const r = cloneDraft('base-b', 'base-b-empty', { empty: true });
  const main = read(path.join(r.dir, 'draft_content.json')), tl = read(path.join(r.dir, 'Timelines', TL, 'draft_content.json'));
  assert.equal(main, tl, 'main file and Timelines copy stay identical');
  assert.ok(main.includes(`"big_test_id":${BIG_IN_CONTENT}`) && main.includes(`[1,${BIG_IN_CONTENT},-${BIG_IN_CONTENT}]`));
  assertIdsExact(read(path.join(r.dir, 'draft_meta_info.json')), 'empty clone meta');
});

test('save leaves draft_meta_info.json byte-identical when the meta did not change', () => {
  const dir = writeDraft('save-meta');
  const metaPath = path.join(dir, 'draft_meta_info.json'), h = sha(metaPath), mtime = fs.statSync(metaPath).mtimeMs;
  const d = new CapCutDraft('save-meta');
  d.rawPatch({ name: 'edited' }); // a content edit, so save has something to write
  d.save();
  assert.equal(sha(metaPath), h, 'meta bytes unchanged');
  assert.equal(fs.statSync(metaPath).mtimeMs, mtime, 'meta not rewritten at all');
  assert.equal(fs.existsSync(metaPath + '.mcpbak'), false, 'no meta backup when nothing is written');
  assertIdsExact(read(metaPath), 'meta after save');
});

test('save still writes the meta when it did change, keeping the big ids exact', () => {
  const dir = writeDraft('save-meta-changed');
  const metaPath = path.join(dir, 'draft_meta_info.json');
  const d = new CapCutDraft('save-meta-changed');
  d.meta.draft_name = 'renamed';
  d.save();
  const text = read(metaPath);
  assert.ok(text.includes('"draft_name":"renamed"'));
  assertIdsExact(text, 'rewritten meta');
  assert.equal(read(metaPath + '.mcpbak'), metaText('save-meta-changed'), 'previous meta backed up');
});

test('save keeps big ints in draft_content.json and writes an identical Timelines copy', () => {
  const dir = writeDraft('save-content');
  const d = new CapCutDraft('save-content');
  d.rawPatch({ name: 'edited' });
  const r = d.save();
  assert.equal(r.timelineCopy.updated, true);
  const main = read(path.join(dir, 'draft_content.json')), tl = read(path.join(dir, 'Timelines', TL, 'draft_content.json'));
  assert.equal(main, tl);
  assert.ok(main.includes(`"big_test_id":${BIG_IN_CONTENT}`) && main.includes(`[1,${BIG_IN_CONTENT},-${BIG_IN_CONTENT}]`));
  assert.ok(main.includes('"name":"edited"'));
  assert.equal(read(path.join(dir, 'draft_content.json.mcpbak')), contentText, 'previous content backed up');
});

test('session dirty tracking works with lossless values', () => {
  writeDraft('session-dirty');
  const ss = new SessionStore();
  const d = ss.get('session-dirty');
  assert.ok(JSON.isRawJSON(d.meta.tm_draft_cloud_entry_id) && JSON.isRawJSON(d.content.big_test_id));
  assert.equal(ss.status('session-dirty').dirty, false, 'freshly loaded: not dirty');
  d.rawPatch({ name: 'x' });
  assert.equal(ss.status('session-dirty').dirty, true);
  assert.deepEqual(ss.discard('session-dirty'), { discarded: 'session-dirty', hadSession: true });
  ss.get('session-dirty');
  assert.equal(ss.status('session-dirty').dirty, false, 'reopened from disk: not dirty');
});

// ---- addAudio / split: the template and split paths copy materials and segments with cloneJson ----
// distinct int64 values, so each copy can be counted in the saved file
const B = { amat: '7712131147106353001', aseg: '7712131147106353002', aref: '7712131147106353003',
  vseg: '7712131147106353004', vref: '7712131147106353005' };
const roundedOf = v => String(Number(v)); // what plain JSON would have written
// a draft with an audio clip (material + speed ref) and a video clip (speed ref), each carrying big ints
function writeMediaDraft(name) {
  const text = '{"id":"' + TL + '","duration":10000000,"fps":30,"name":"m","materials":{'
    + `"audios":[{"id":"AM1","type":"music","name":"song.mp3","path":"C:/x/song.mp3","duration":10000000,"cloud_big":${B.amat}}],`
    + '"videos":[{"id":"VM1","type":"video","material_name":"clip.mp4","path":"","duration":10000000}],'
    + `"speeds":[{"id":"SP-A","type":"speed","speed":1.0,"big_ref":${B.aref}},{"id":"SP-V","type":"speed","speed":1.0,"big_ref":${B.vref}}]},`
    + '"tracks":['
    + '{"id":"TRK-V","type":"video","name":"","segments":[{"id":"VS1","material_id":"VM1","extra_material_refs":["SP-V"],"render_index":0,"track_render_index":0,'
    + `"big_seg":${B.vseg},"target_timerange":{"start":0,"duration":10000000},"source_timerange":{"start":0,"duration":10000000}}]},`
    + '{"id":"TRK-A","type":"audio","name":"","segments":[{"id":"AS1","material_id":"AM1","extra_material_refs":["SP-A"],"render_index":0,"track_render_index":1,'
    + `"big_seg":${B.aseg},"target_timerange":{"start":0,"duration":10000000},"source_timerange":{"start":0,"duration":10000000}}]}]}`;
  const dir = path.join(TMP, name);
  fs.mkdirSync(path.join(dir, 'Timelines', TL), { recursive: true });
  fs.writeFileSync(path.join(dir, 'draft_content.json'), text);
  fs.writeFileSync(path.join(dir, 'Timelines', TL, 'draft_content.json'), text);
  fs.writeFileSync(path.join(dir, 'draft_meta_info.json'), metaText(name));
  return dir;
}
const count = (text, v) => text.split(':' + v).length - 1;
// saved main file == Timelines copy, every big int appears `expected[k]` times exactly, no rounded form anywhere
function assertSavedExact(dir, expected, where) {
  const main = read(path.join(dir, 'draft_content.json'));
  assert.equal(main, read(path.join(dir, 'Timelines', TL, 'draft_content.json')), `${where}: Timelines copy identical`);
  for (const [k, v] of Object.entries(B)) {
    assert.equal(count(main, v), expected[k], `${where}: ${k} (${v}) appears ${expected[k]} time(s)`);
    assert.equal(main.includes(roundedOf(v)), false, `${where}: rounded ${roundedOf(v)} must not appear`);
  }
  assertIdsExact(read(path.join(dir, 'draft_meta_info.json')), `${where} meta`);
  assert.equal(fs.existsSync(path.join(dir, 'draft_meta_info.json.mcpbak')), false, `${where}: meta not rewritten`);
  return main;
}

test('addAudio: the material, segment and extra refs cloned from the template keep big ints exact, also after save', () => {
  const dir = writeMediaDraft('add-audio-big');
  const mp3 = path.join(TMP, 'add-audio-big.mp3'); fs.writeFileSync(mp3, ''); // placeholder: duration passed explicitly
  const d = new CapCutDraft('add-audio-big');
  const r = d.addAudio(mp3, { atUs: 10_000_000, durUs: 2_000_000 });
  const seg = d.content.tracks[r.trackIndex].segments.find(s => s.id === r.segmentId);
  const mat = d.content.materials.audios.find(m => m.id === seg.material_id);
  const ref = d.content.materials.speeds.find(m => m.id === seg.extra_material_refs[0]);
  assert.notEqual(mat.id, 'AM1'); assert.notEqual(seg.id, 'AS1'); assert.notEqual(ref.id, 'SP-A');
  for (const [v, want] of [[mat.cloud_big, B.amat], [seg.big_seg, B.aseg], [ref.big_ref, B.aref]]) {
    assert.ok(JSON.isRawJSON(v), 'still a lossless value in memory');
    assert.equal(JSON.stringify(v), want);
  }
  d.save();
  const main = assertSavedExact(dir, { amat: 2, aseg: 2, aref: 2, vseg: 1, vref: 1 }, 'after addAudio + save');
  // the saved copy is a separate material/segment/ref, each with the exact value
  const saved = parseJson(main);
  const sSeg = saved.tracks[r.trackIndex].segments.find(s => s.id === r.segmentId);
  assert.equal(JSON.stringify(saved.materials.audios.find(m => m.id === sSeg.material_id).cloud_big), B.amat);
  assert.equal(JSON.stringify(saved.materials.speeds.find(m => m.id === sSeg.extra_material_refs[0]).big_ref), B.aref);
  assert.equal(JSON.stringify(sSeg.big_seg), B.aseg);
});

test('split: the right half and its cloned extra refs keep big ints exact (video and audio), also after save', () => {
  const dir = writeMediaDraft('split-big');
  const d = new CapCutDraft('split-big');
  const v = d.splitSegment('VS1', 4_000_000);
  const a = d.splitSegment('AS1', 6_000_000);
  for (const [half, segKey, refKey] of [[v.right, 'vseg', 'vref'], [a.right, 'aseg', 'aref']]) {
    const { s } = d._find(half);
    assert.equal(JSON.stringify(s.big_seg), B[segKey]);
    const ref = d.content.materials.speeds.find(m => m.id === s.extra_material_refs[0]);
    assert.ok(!['SP-A', 'SP-V'].includes(ref.id), 'the right half got its own ref copy');
    assert.equal(JSON.stringify(ref.big_ref), B[refKey]);
  }
  // the left halves still point at the original refs, untouched
  assert.deepEqual([d._find('VS1').s.extra_material_refs, d._find('AS1').s.extra_material_refs], [['SP-V'], ['SP-A']]);
  d.save();
  assertSavedExact(dir, { amat: 1, aseg: 2, aref: 2, vseg: 2, vref: 2 }, 'after split + save');
  // reopening from disk and saving again changes nothing: the round trip is stable
  const before = read(path.join(dir, 'draft_content.json'));
  new CapCutDraft('split-big').save();
  assert.equal(read(path.join(dir, 'draft_content.json')), before, 'load + save of the saved file is byte-identical');
});

test('raw_patch: big ints elsewhere survive; a patch on a big-int key replaces it instead of merging into it', () => {
  const dir = writeDraft('raw-patch');
  const d = new CapCutDraft('raw-patch');
  // unrelated keys: the big ints are untouched
  d.rawPatch({ nested: { extra: 1 } });
  assert.equal(JSON.stringify(d.content.nested), `{"list":[1,${BIG_IN_CONTENT},-${BIG_IN_CONTENT}],"extra":1}`);
  assert.ok(JSON.isRawJSON(d.content.big_test_id));
  // an object over a big-int value replaces it (merging into the frozen raw value would throw)
  assert.doesNotThrow(() => d.rawPatch({ big_test_id: { a: 1 } }));
  assert.deepEqual(d.content.big_test_id, { a: 1 });
  // a number over a big-int value replaces it too
  d.rawPatch({ big_test_id: 42 });
  assert.equal(d.content.big_test_id, 42);
  d.save();
  const main = read(path.join(dir, 'draft_content.json'));
  assert.ok(main.includes('"big_test_id":42'));
  assert.ok(main.includes(`[1,${BIG_IN_CONTENT},-${BIG_IN_CONTENT}]`), 'other big ints still exact after save');
  assertIdsExact(read(path.join(dir, 'draft_meta_info.json')), 'meta after raw_patch save');
});
