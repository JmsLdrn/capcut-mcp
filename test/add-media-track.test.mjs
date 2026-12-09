// Track choice for add_audio / add_video / add_image when trackIndex is omitted. Synthetic drafts only:
// CAPCUT_DRAFTS_DIR points at a fresh temp folder, so the real CapCut drafts folder is never touched.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const US = 1e6;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-mcp-addmedia-'));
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
const MUSIC_END = 37_667_000;

// one video clip 0-10 s and, on an audio track, music from 0 to 37.667 s (the 1125 situation)
function draft(name) {
  const vmat = { id: id('VMAT'), type: 'video', material_name: 'clip.mp4' };
  const amat = { id: id('AMAT'), type: 'music', name: 'song.mp3' };
  const content = {
    id: id('TL'), duration: MUSIC_END, fps: 30,
    materials: { videos: [vmat], audios: [amat], texts: [] },
    tracks: [track('video', [seg(vmat.id, 0, 10 * US, 0)]), track('audio', [seg(amat.id, 0, MUSIC_END, 1)])],
  };
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'draft_content.json'), JSON.stringify(content));
  return new CapCutDraft(name);
}
const trackOf = (d, segId) => d.content.tracks.findIndex(t => t.segments.some(s => s.id === segId));

let MP3, MP4, PNG;
before(() => {
  assert.equal(path.resolve(DRAFTS_DIR), path.resolve(TMP), 'tests must run against the temp drafts dir');
  const media = path.join(TMP, '_media'); fs.mkdirSync(media);
  MP3 = path.join(media, 'sfx.mp3'); MP4 = path.join(media, 'b.mp4'); PNG = path.join(media, 'c.png');
  for (const f of [MP3, MP4, PNG]) fs.writeFileSync(f, ''); // placeholders: durations are passed explicitly
});
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

test('audio over a busy audio track goes to a new audio track and validate stays ok', () => {
  const d = draft('audio-busy');
  assert.equal(d.validate().ok, true);
  const r = d.addAudio(MP3, { atUs: Math.round(6.6 * US), durUs: 2 * US });
  const ti = trackOf(d, r.segmentId);
  assert.equal(ti, 2, 'a third track was created');
  assert.equal(d.content.tracks[ti].type, 'audio');
  assert.equal(d.content.tracks[1].segments.length, 1, 'the music track is untouched');
  const v = d.validate();
  assert.deepEqual(v.issues, []);
  assert.equal(v.ok, true);
});

test('audio goes to an existing audio track that is free over its range instead of making another one', () => {
  const d = draft('audio-second-free');
  const first = d.addAudio(MP3, { atUs: Math.round(6.6 * US), durUs: 2 * US }); // -> new track 2
  const second = d.addAudio(MP3, { atUs: 20 * US, durUs: 2 * US }); // busy on track 1, free on track 2
  assert.equal(trackOf(d, first.segmentId), 2);
  assert.equal(trackOf(d, second.segmentId), 2);
  assert.equal(d.content.tracks.length, 3);
  assert.equal(d.validate().ok, true);
});

test('audio in a free range reuses the existing audio track', () => {
  const d = draft('audio-free');
  const r = d.addAudio(MP3, { atUs: MUSIC_END, durUs: 2 * US }); // starts exactly where the music ends: touching is not overlapping
  assert.equal(trackOf(d, r.segmentId), 1);
  assert.equal(d.content.tracks.length, 2);
  assert.equal(d.validate().ok, true);
});

test('an explicit trackIndex is still honoured, even if it overlaps', () => {
  const d = draft('audio-explicit');
  const r = d.addAudio(MP3, { atUs: Math.round(6.6 * US), durUs: 2 * US, trackIndex: 1 });
  assert.equal(trackOf(d, r.segmentId), 1);
  assert.equal(d.content.tracks.length, 2);
  assert.ok(d.validate().issues.includes('1 overlapping segment(s) on a single track'));
});

test('an explicit trackIndex of the wrong type is still rejected for audio', () => {
  const d = draft('audio-wrong-type');
  assert.throws(() => d.addAudio(MP3, { atUs: 0, durUs: US, trackIndex: 0 }), /audio can only go on an audio track/);
});

test('video and image follow the same rule on video tracks', () => {
  const d = draft('video-image');
  const busy = d.addVideo(MP4, { atUs: 5 * US, durUs: 2 * US }); // overlaps clip 0-10 s
  assert.equal(d.content.tracks[trackOf(d, busy.segmentId)].type, 'video');
  assert.equal(trackOf(d, busy.segmentId), 2, 'busy range -> new video track');
  const free = d.addImage(PNG, { atUs: 10 * US, durUs: 3 * US }); // free on the main video track
  assert.equal(trackOf(d, free.segmentId), 0);
  const explicit = d.addVideo(MP4, { atUs: 20 * US, durUs: US, trackIndex: 2 });
  assert.equal(trackOf(d, explicit.segmentId), 2);
  assert.equal(d.content.tracks.length, 3);
  assert.equal(d.validate().ok, true);
});
