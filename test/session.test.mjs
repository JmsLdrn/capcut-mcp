// In-memory session observability: where add_* put a segment, reading the session vs the disk, and that
// validate sees the same state. Synthetic drafts only: CAPCUT_DRAFTS_DIR points at a fresh temp folder,
// so the real CapCut drafts folder is never touched.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const US = 1e6;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-mcp-session-'));
process.env.CAPCUT_DRAFTS_DIR = TMP;
process.env.CAPCUT_TEMPLATE_DRAFT = 'tpl-none';
const { DRAFTS_DIR } = await import('../src/core.js');
const { SessionStore } = await import('../src/session.js');

let n = 0;
const id = p => `${p}-${++n}`;
const seg = (matId, startUs, durUs, ri) => ({
  id: id('SEG'), material_id: matId, extra_material_refs: [], render_index: ri, track_render_index: 0,
  target_timerange: { start: startUs, duration: durUs }, source_timerange: { start: 0, duration: durUs },
  clip: { alpha: 1, flip: { horizontal: false, vertical: false }, rotation: 0, scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 } },
});
const track = (type, segments) => ({ id: id('TRK'), type, name: '', segments });
const END = 37_667_000;

// video 0-10 s, a text 0-3 s, and TWO audio tracks both busy over the whole timeline
function writeDraft(name) {
  const vmat = { id: id('VMAT'), type: 'video', material_name: 'clip.mp4' };
  const a1 = { id: id('AMAT'), type: 'music', name: 'song.mp3' };
  const a2 = { id: id('AMAT'), type: 'music', name: 'voice.mp3' };
  const tmat = { id: id('TMAT'), type: 'text', content: JSON.stringify({ text: 'hi', styles: [{ range: [0, 2], size: 10 }] }) };
  const content = {
    id: id('TL'), duration: END, fps: 30,
    materials: { videos: [vmat], audios: [a1, a2], texts: [tmat] },
    tracks: [track('video', [seg(vmat.id, 0, 10 * US, 0)]), track('audio', [seg(a1.id, 0, END, 1)]),
      track('audio', [seg(a2.id, 0, END, 2)]), track('text', [seg(tmat.id, 0, 3 * US, 3)])],
  };
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'draft_content.json'), JSON.stringify(content));
  return name;
}
const segIds = tl => tl.tracks.flatMap(t => t.segments.map(s => s.id));

let MP3, MP4;
before(() => {
  assert.equal(path.resolve(DRAFTS_DIR), path.resolve(TMP), 'tests must run against the temp drafts dir');
  const media = path.join(TMP, '_media'); fs.mkdirSync(media);
  MP3 = path.join(media, 'sfx.mp3'); MP4 = path.join(media, 'b.mp4');
  for (const f of [MP3, MP4]) fs.writeFileSync(f, ''); // placeholders: durations are passed explicitly
});
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

test('add_audio without trackIndex over busy audio tracks reports the new track index and id', () => {
  const name = writeDraft('busy-audio'), ss = new SessionStore();
  const r = ss.get(name).addAudio(MP3, { atUs: 10 * US, durUs: 5 * US });
  const d = ss.get(name);
  assert.equal(r.trackIndex, 4, 'both audio tracks are busy at 10-15 s, so a fifth track is made');
  assert.equal(r.trackId, d.content.tracks[4].id);
  assert.equal(r.trackType, 'audio');
  assert.equal(r.newTrack, true);
  assert.equal(r.endUs, 15 * US);
  assert.ok(d.content.tracks[4].segments.some(s => s.id === r.segmentId));
});

test('add_* report an existing track with newTrack:false; add_video and add_text report too', () => {
  const name = writeDraft('report-all'), ss = new SessionStore(), d = ss.get(name);
  const a = d.addAudio(MP3, { atUs: END, durUs: US }); // touching the end of the music: free on track 1
  assert.deepEqual([a.trackIndex, a.trackId, a.newTrack], [1, d.content.tracks[1].id, false]);
  const v = d.addVideo(MP4, { atUs: 10 * US, durUs: US });
  assert.deepEqual([v.trackIndex, v.trackId, v.trackType, v.newTrack], [0, d.content.tracks[0].id, 'video', false]);
  const t = d.addText('yo', { atUs: 5 * US, durUs: US });
  assert.deepEqual([t.trackIndex, t.trackId, t.trackType, t.newTrack], [3, d.content.tracks[3].id, 'text', false]);
});

test('session read shows the unsaved segment, disk read does not, and both say where they came from', () => {
  const name = writeDraft('read-sources'), ss = new SessionStore();
  const r = ss.get(name).addAudio(MP3, { atUs: 10 * US, durUs: 5 * US });

  const mem = ss.read(name, 'session');
  assert.equal(mem.source, 'session');
  assert.equal(mem.sessionActive, true);
  assert.equal(mem.dirty, true);
  const t = mem.tracks[r.trackIndex];
  assert.equal(t.id, r.trackId);
  assert.equal(t.type, 'audio');
  const s = t.segments.find(x => x.id === r.segmentId);
  assert.deepEqual([s.atSec, s.durSec], [10, 5]);

  const disk = ss.read(name, 'disk');
  assert.equal(disk.source, 'disk');
  assert.equal(disk.sessionActive, true);
  assert.equal(disk.dirty, true, 'disk read warns that the session has unsaved edits');
  assert.match(disk.note, /unsaved edits/);
  assert.ok(!segIds(disk).includes(r.segmentId));
  assert.equal(disk.tracks.length, 4);
  assert.deepEqual(ss.read(name), { ...disk, capcutRunning: ss.read(name).capcutRunning }, 'default source is disk');
});

test('reading the session (or validating) never opens one', () => {
  const name = writeDraft('no-session'), ss = new SessionStore();
  const mem = ss.read(name, 'session');
  assert.equal(mem.source, 'session');
  assert.equal(mem.sessionActive, false);
  assert.equal(mem.timeline, null);
  assert.match(mem.note, /no active session/);
  const v = ss.validate(name);
  assert.equal(v.source, 'disk');
  assert.equal(v.sessionActive, false);
  assert.equal(v.ok, true);
  assert.equal(ss.read(name, 'disk').sessionActive, false);
  assert.equal(ss.has(name), false, 'no session was created as a side effect');
  assert.throws(() => ss.read(name, 'memory'), /source must be/);
});

test('validate checks the same in-memory state as the session read', () => {
  const name = writeDraft('validate-same'), ss = new SessionStore();
  const d = ss.get(name);
  assert.deepEqual(ss.validate(name), { source: 'session', sessionActive: true, dirty: false, loadedAt: ss.status(name).loadedAt, ok: true, issues: [], warnings: [] });
  // force an overlap on audio track 1 in memory only
  const r = d.addAudio(MP3, { atUs: 10 * US, durUs: 5 * US, trackIndex: 1 });
  const v = ss.validate(name);
  assert.equal(v.source, 'session');
  assert.equal(v.dirty, true);
  assert.equal(v.ok, false);
  assert.ok(v.issues.includes('1 overlapping segment(s) on a single track'));
  const mem = ss.read(name, 'session');
  assert.equal(mem.dirty, v.dirty);
  assert.ok(mem.tracks[1].segments.some(s => s.id === r.segmentId), 'the overlap validate reports is the one the session read shows');
  // the disk copy is still clean
  assert.ok(!segIds(ss.read(name, 'disk')).includes(r.segmentId));
});

test('after discard the session is gone and nothing differs from disk', () => {
  const name = writeDraft('discard'), ss = new SessionStore();
  const before = ss.read(name, 'disk');
  ss.get(name).addAudio(MP3, { atUs: 10 * US, durUs: 5 * US });
  assert.equal(ss.status(name).dirty, true);
  assert.deepEqual(ss.discard(name), { discarded: name, hadSession: true });
  const mem = ss.read(name, 'session');
  assert.equal(mem.sessionActive, false);
  assert.equal(mem.dirty, false);
  // reopening (as the next edit would) loads exactly what is on disk
  ss.get(name);
  const reopened = ss.read(name, 'session');
  assert.equal(reopened.dirty, false);
  const strip = tl => ({ ...tl, source: null, sessionActive: null, loadedAt: null, capcutRunning: null, note: null });
  assert.deepEqual(strip(reopened), strip(before));
});
