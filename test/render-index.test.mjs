// render_index of newly added / split segments. Synthetic drafts only: CAPCUT_DRAFTS_DIR points at a fresh
// temp folder, so the real CapCut drafts folder is never touched.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const US = 1e6;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-mcp-renderindex-'));
process.env.CAPCUT_DRAFTS_DIR = TMP;
process.env.CAPCUT_TEMPLATE_DRAFT = 'tpl-none';
const { CapCutDraft, DRAFTS_DIR } = await import('../src/core.js');

let n = 0;
const id = p => `${p}-${++n}`;
const seg = (matId, startUs, durUs, ri) => ({
  id: id('SEG'), material_id: matId, extra_material_refs: [], render_index: ri, track_render_index: 0,
  target_timerange: { start: startUs, duration: durUs }, source_timerange: { start: 0, duration: durUs },
  clip: { alpha: 1, flip: { horizontal: false, vertical: false }, rotation: 0, scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 } },
});
const track = (type, segments) => ({ id: id('TRK'), type, name: '', segments });
const TOP = 14009; // highest render_index in the draft, as in 1125_mcp_teste
const END = 37_667_000;

// video 0-10 s (render_index 0), a subtitle 0-3 s at render_index 14009, music 0-37.667 s (render_index 0)
function draft(name) {
  const vmat = { id: id('VMAT'), type: 'video', material_name: 'clip.mp4' };
  const amat = { id: id('AMAT'), type: 'music', name: 'song.mp3' };
  const tmat = { id: id('TMAT'), type: 'subtitle', content: JSON.stringify({ text: 'x', styles: [{ range: [0, 1], size: 8, fill: { content: { solid: { color: [1, 1, 1] } } } }] }) };
  const content = {
    id: id('TL'), duration: END, fps: 30,
    materials: { videos: [vmat], audios: [amat], texts: [tmat] },
    tracks: [
      track('video', [seg(vmat.id, 0, 10 * US, 0)]),
      track('text', [seg(tmat.id, 0, 3 * US, TOP)]),
      track('audio', [seg(amat.id, 0, END, 0)]),
    ],
  };
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'draft_content.json'), JSON.stringify(content));
  return new CapCutDraft(name);
}
const segOf = (d, segId) => d.content.tracks.flatMap(t => t.segments).find(s => s.id === segId);

let MP3, MP4, PNG;
before(() => {
  assert.equal(path.resolve(DRAFTS_DIR), path.resolve(TMP), 'tests must run against the temp drafts dir');
  const media = path.join(TMP, '_media'); fs.mkdirSync(media);
  MP3 = path.join(media, 'sfx.mp3'); MP4 = path.join(media, 'b.mp4'); PNG = path.join(media, 'c.png');
  for (const f of [MP3, MP4, PNG]) fs.writeFileSync(f, ''); // placeholders: durations are passed explicitly
});
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

test('added audio gets render_index 0, not the next layer', () => {
  const d = draft('audio-add');
  const r = d.addAudio(MP3, { atUs: 10 * US, durUs: 5 * US });
  assert.equal(segOf(d, r.segmentId).render_index, 0);
  const r2 = d.addAudio(MP3, { atUs: END, durUs: 2 * US, trackIndex: 2 }); // right after the music: no overlap
  assert.equal(segOf(d, r2.segmentId).render_index, 0, 'also on an explicit track');
  assert.equal(d.validate().ok, true);
});

test('adding audio does not push the next visual layer up', () => {
  const d = draft('audio-then-text');
  d.addAudio(MP3, { atUs: 10 * US, durUs: 5 * US });
  const t = d.addText('T', { textType: 'subtitle', atUs: 5 * US, durUs: US });
  assert.equal(segOf(d, t.segmentId).render_index, TOP + 1);
});

test('splitting audio keeps render_index 0 on both halves', () => {
  const d = draft('audio-split');
  const r = d.addAudio(MP3, { atUs: 10 * US, durUs: 5 * US });
  const { left, right } = d.splitSegment(r.segmentId, 12 * US);
  assert.equal(segOf(d, left).render_index, 0);
  assert.equal(segOf(d, right).render_index, 0);
});

test('splitting audio that carries a stale non-zero render_index resets both halves to 0', () => {
  const d = draft('audio-split-stale');
  const music = d.content.tracks[2].segments[0];
  music.render_index = 14010; // as written by the old addAudio
  const { left, right } = d.splitSegment(music.id, 20 * US);
  assert.equal(segOf(d, left).render_index, 0);
  assert.equal(segOf(d, right).render_index, 0);
});

test('video, image and text keep getting the next render_index', () => {
  const d = draft('visual');
  const v = d.addVideo(MP4, { atUs: 10 * US, durUs: 2 * US });
  assert.equal(segOf(d, v.segmentId).render_index, TOP + 1);
  const i = d.addImage(PNG, { atUs: 12 * US, durUs: 2 * US });
  assert.equal(segOf(d, i.segmentId).render_index, TOP + 2);
  const t = d.addText('T', { textType: 'subtitle', atUs: 5 * US, durUs: US });
  assert.equal(segOf(d, t.segmentId).render_index, TOP + 3);
});

test('splitting a visual segment keeps the left half and gives the right half the next render_index', () => {
  const d = draft('visual-split');
  const clip = d.content.tracks[0].segments[0];
  const { left, right } = d.splitSegment(clip.id, 4 * US);
  assert.equal(segOf(d, left).render_index, 0);
  assert.equal(segOf(d, right).render_index, TOP + 1);
  const sub = d.content.tracks[1].segments[0];
  const s2 = d.splitSegment(sub.id, 1 * US);
  assert.equal(segOf(d, s2.left).render_index, TOP);
  assert.equal(segOf(d, s2.right).render_index, TOP + 2);
});
