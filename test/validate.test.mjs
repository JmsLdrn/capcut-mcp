// Validator tests on synthetic drafts only. CAPCUT_DRAFTS_DIR points at a fresh temp folder, so the real
// CapCut drafts folder is never read or written. Run with: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const US = 1e6;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-mcp-test-'));
process.env.CAPCUT_DRAFTS_DIR = TMP;
process.env.CAPCUT_TEMPLATE_DRAFT = 'tpl';
const { CapCutDraft, DRAFTS_DIR } = await import('../src/core.js');

let n = 0;
const id = p => `${p}-${++n}`;
const seg = (matId, startUs, durUs, ri, extra = {}) => ({
  id: id('SEG'), material_id: matId, extra_material_refs: [], render_index: ri, track_render_index: 0,
  target_timerange: { start: startUs, duration: durUs }, source_timerange: { start: 0, duration: durUs },
  clip: { alpha: 1, flip: { horizontal: false, vertical: false }, rotation: 0, scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 } },
  ...extra,
});
const track = (type, segments) => ({ id: id('TRK'), type, name: '', segments });

function writeDraft(name, content) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'draft_content.json'), JSON.stringify(content));
  return name;
}

// a timeline shaped like draft "1125": 20 sequential video clips all with render_index 0,
// plus one audio clip from 0 to 37.667 s that also has render_index 0
function like1125() {
  const total = 37_667_000, clips = 20, step = Math.floor(total / clips);
  const videos = [], vsegs = [];
  for (let i = 0; i < clips; i++) {
    const m = { id: id('VMAT'), type: 'video', material_name: `clip${i}.mp4` }; // no path: no missing-media noise
    videos.push(m);
    const start = i * step, dur = i === clips - 1 ? total - start : step;
    vsegs.push(seg(m.id, start, dur, 0));
  }
  const amat = { id: id('AMAT'), type: 'music', name: 'song.mp3' };
  return {
    id: id('TL'), duration: total, fps: 30,
    materials: { videos, audios: [amat], texts: [] },
    tracks: [track('video', vsegs), track('audio', [seg(amat.id, 0, total, 0)])],
  };
}

before(() => {
  assert.equal(path.resolve(DRAFTS_DIR), path.resolve(TMP), 'tests must run against the temp drafts dir');
  // template draft with a subtitle-typed text segment, used by addText when the draft has no text layer
  const tmat = { id: id('TMAT'), type: 'subtitle', content: JSON.stringify({ text: 'x', styles: [{ range: [0, 1], size: 8, fill: { content: { solid: { color: [1, 1, 1] } } } }] }) };
  writeDraft('tpl', { id: id('TL'), duration: 3 * US, materials: { texts: [tmat] }, tracks: [track('text', [seg(tmat.id, 0, 3 * US, 5)])] });
});
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

test('video and audio overlapping with the same render_index are not an issue (the 1125 case)', () => {
  const d = new CapCutDraft(writeDraft('fake1125', like1125()));
  const v = d.validate();
  assert.deepEqual(v.issues, []);
  assert.equal(v.ok, true);
});

test('two overlapping visual segments with the same render_index are still flagged', () => {
  const c = like1125();
  const extra = { id: id('VMAT'), type: 'video', material_name: 'overlay.mp4' };
  c.materials.videos.push(extra);
  c.tracks.push(track('video', [seg(extra.id, Math.round(0.5 * US), 1 * US, 0)])); // overlaps clip 0 (and the audio) at render_index 0
  const v = new CapCutDraft(writeDraft('clash-video', c)).validate();
  assert.equal(v.ok, false);
  // only the video x video pair counts; the audio clip under them adds nothing
  assert.ok(v.issues.includes('1 overlapping segment pair(s) share a render_index (ambiguous layer order)'), JSON.stringify(v.issues));
});

test('text over video with the same render_index is still flagged', () => {
  const c = like1125();
  const tm = { id: id('TMAT'), type: 'text', content: '{"text":"a"}' };
  c.materials.texts.push(tm);
  c.tracks.push(track('text', [seg(tm.id, 0, 1 * US, 0)]));
  const v = new CapCutDraft(writeDraft('clash-text', c)).validate();
  assert.equal(v.ok, false);
  assert.ok(v.issues.some(s => s.includes('share a render_index')), JSON.stringify(v.issues));
});

test('two overlapping audio clips with the same render_index are not an issue (audio is mixed, not layered)', () => {
  const c = like1125();
  const a2 = { id: id('AMAT'), type: 'sound', name: 'sfx.mp3' };
  c.materials.audios.push(a2);
  c.tracks.push(track('audio', [seg(a2.id, 5 * US, 2 * US, 0)]));
  const v = new CapCutDraft(writeDraft('two-audio', c)).validate();
  assert.deepEqual(v.issues, []);
});

test('adding a subtitle text (TESTE at 6.6 s for 2.5 s) over a 1125-like timeline adds no issues', () => {
  const d = new CapCutDraft(writeDraft('add-text', like1125()));
  const beforeV = d.validate();
  // the timeline has no text track: add_text no longer makes one by itself
  assert.throws(() => d.addText('TESTE', { textType: 'subtitle', atUs: Math.round(6.6 * US), durUs: Math.round(2.5 * US) }),
    /draft "add-text" has no text track\. Add one first with capcut_add_track/);
  assert.equal(d.content.tracks.length, 2);
  assert.equal(d.content.materials.texts.length, 0, 'the rejected call added no material');
  const ti = d.addTrack('text'); // what capcut_add_track does
  const r = d.addText('TESTE', { textType: 'subtitle', atUs: Math.round(6.6 * US), durUs: Math.round(2.5 * US) });
  assert.equal(r.trackIndex, ti);
  assert.equal(r.newTrack, false);
  const afterV = d.validate();
  assert.deepEqual(afterV.issues, beforeV.issues);
  assert.equal(afterV.ok, true);
  const s = d.content.tracks.flatMap(t => t.segments).find(x => x.id === r.segmentId);
  assert.ok(s.render_index > 0, 'new text gets a fresh render_index above the existing layers');
  assert.equal(d.content.materials.texts.find(m => m.id === s.material_id).type, 'subtitle');
  // nothing was written: the synthetic draft on disk is unchanged
  const disk = JSON.parse(fs.readFileSync(path.join(TMP, 'add-text', 'draft_content.json'), 'utf8'));
  assert.equal(disk.tracks.length, 2);
});
