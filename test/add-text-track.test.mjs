// Track choice for add_text when trackIndex is omitted: the whole [at, at+dur) range must be free on the chosen
// text track. Synthetic drafts only: CAPCUT_DRAFTS_DIR points at a fresh temp folder, so the real CapCut drafts
// folder is never touched.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const US = 1e6;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-mcp-addtext-'));
process.env.CAPCUT_DRAFTS_DIR = TMP;
process.env.CAPCUT_TEMPLATE_DRAFT = 'tpl-text'; // written in before(); only a draft with no text layer uses it
const { CapCutDraft, DRAFTS_DIR } = await import('../src/core.js');

let n = 0;
const id = p => `${p}-${++n}`;
const us = sec => Math.round(sec * US);
const seg = (matId, startUs, durUs, ri) => ({
  id: id('SEG'), material_id: matId, extra_material_refs: [], render_index: ri, track_render_index: 0,
  target_timerange: { start: startUs, duration: durUs }, source_timerange: { start: 0, duration: durUs },
  clip: { alpha: 1, flip: { horizontal: false, vertical: false }, rotation: 0, scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 } },
});
const track = (type, segments) => ({ id: id('TRK'), type, name: '', segments });
const END = 37_667_000;

// textTracks: one array of [startSec, durSec] per text track. Track 0 is video, track 1 audio, text tracks from 2.
function draft(name, textTracks) {
  const vmat = { id: id('VMAT'), type: 'video', material_name: 'clip.mp4' };
  const amat = { id: id('AMAT'), type: 'music', name: 'song.mp3' };
  const texts = [];
  let ri = 14000;
  const tracks = [track('video', [seg(vmat.id, 0, END, 0)]), track('audio', [seg(amat.id, 0, END, 0)])];
  for (const ranges of textTracks) {
    tracks.push(track('text', ranges.map(([a, d]) => {
      const m = { id: id('TMAT'), type: 'text', content: JSON.stringify({ text: 'x', styles: [{ range: [0, 1], size: 10 }] }) };
      texts.push(m);
      return seg(m.id, us(a), us(d), ri++);
    })));
  }
  const content = { id: id('TL'), duration: END, fps: 30, materials: { videos: [vmat], audios: [amat], texts }, tracks };
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'draft_content.json'), JSON.stringify(content));
  return new CapCutDraft(name);
}
const trackOf = (d, segId) => d.content.tracks.findIndex(t => t.segments.some(s => s.id === segId));
const counts = d => ({ tracks: d.content.tracks.length, texts: d.content.materials.texts.length, segs: d.content.tracks.reduce((k, t) => k + t.segments.length, 0) });

// the text tracks of 1125_validacao_ids_02: subtitle 0-3.333, subtitles from 3.4, text 0.633-3.633
const LIKE_1125 = [[[0, 3.333]], [[3.4, 3.167], [9.2, 5.933]], [[0.633, 3]]];

before(() => {
  assert.equal(path.resolve(DRAFTS_DIR), path.resolve(TMP), 'tests must run against the temp drafts dir');
  draft('tpl-text', [[[0, 1]]]);
});
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

test('the first text track is busy over the range: the text goes to the next text track that is free (the 1125 case)', () => {
  const d = draft('busy-first', LIKE_1125);
  const r = d.addText('TESTE', { atUs: 0, durUs: 3 * US });
  assert.equal(r.trackIndex, 3, 'track 2 is busy at 0-3 s; track 3 is free until 3.4 s');
  assert.equal(trackOf(d, r.segmentId), 3);
  assert.equal(r.newTrack, false);
  assert.equal(d.content.tracks.length, 5, 'no track was made');
  assert.equal(d.validate().ok, true);
});

test('a text track free over the whole range is used', () => {
  const d = draft('free', LIKE_1125);
  const r = d.addText('T', { atUs: 4 * US, durUs: 2 * US }); // track 2 ends at 3.333 s
  assert.equal(r.trackIndex, 2);
  assert.equal(d.validate().ok, true);
});

test('a track free at the start but busy later in the range is not chosen', () => {
  const d = draft('free-at-start-only', [[[5, 2]], []]);
  const r = d.addText('T', { atUs: 4 * US, durUs: 2 * US }); // 4-6 s: track 2 is free at 4 s, busy from 5 s
  assert.equal(r.trackIndex, 3);
  assert.equal(d.validate().ok, true);
});

test('an existing segment that starts before and ends after the new range makes the track busy', () => {
  const d = draft('contains', [[[0, 10]], []]);
  const r = d.addText('T', { atUs: 4 * US, durUs: US });
  assert.equal(r.trackIndex, 3);
});

test('an existing segment that starts before the range and ends inside it makes the track busy', () => {
  const d = draft('ends-inside', [[[0, 4.5]], []]);
  const r = d.addText('T', { atUs: 4 * US, durUs: 2 * US });
  assert.equal(r.trackIndex, 3);
});

test('an existing segment that starts inside the range and ends after it makes the track busy', () => {
  const d = draft('starts-inside', [[[5.5, 3]], []]);
  const r = d.addText('T', { atUs: 4 * US, durUs: 2 * US });
  assert.equal(r.trackIndex, 3);
});

test('an existing segment entirely inside the range makes the track busy', () => {
  const d = draft('inside', [[[4.5, 0.5]], []]);
  const r = d.addText('T', { atUs: 4 * US, durUs: 2 * US });
  assert.equal(r.trackIndex, 3);
});

test('segments that only touch the range (end at its start, start at its end) leave the track free', () => {
  const d = draft('touching', [[[0, 4], [6, 2]]]);
  const r = d.addText('T', { atUs: 4 * US, durUs: 2 * US });
  assert.equal(r.trackIndex, 2);
  assert.equal(d.validate().ok, true);
});

test('without durSec the default 3 s duration is the range that must be free', () => {
  const d = draft('default-dur', [[[2.5, 1]], []]);
  const r = d.addText('T', { atUs: 0 }); // 0-3 s overlaps 2.5-3.5 s
  assert.equal(r.trackIndex, 3);
  assert.equal(r.endUs, 3 * US);
});

test('an explicit trackIndex is honoured even if it overlaps', () => {
  const d = draft('explicit', LIKE_1125);
  const r = d.addText('T', { atUs: 0, durUs: 3 * US, trackIndex: 2 });
  assert.equal(trackOf(d, r.segmentId), 2);
  assert.ok(d.validate().issues.includes('1 overlapping segment(s) on a single track'));
});

test('an explicit trackIndex of the wrong type or out of range is still rejected', () => {
  const d = draft('explicit-bad', LIKE_1125);
  assert.throws(() => d.addText('T', { atUs: 0, trackIndex: 1 }), /text can only go on a text track/);
  assert.throws(() => d.addText('T', { atUs: 0, trackIndex: 6 }), /no track at index 6/);
});

test('every text track busy over the range: a clear error, no track made, nothing added', () => {
  const d = draft('all-busy', LIKE_1125);
  const before = counts(d);
  // 3-4 s: track 2 runs to 3.333 s, track 3 starts at 3.4 s, track 4 runs 0.633-3.633 s
  assert.throws(() => d.addText('T', { atUs: 3 * US, durUs: US }),
    /no text track is free from 3s to 4s \(busy: tracks 2, 3, 4\)\. Pass trackIndex/);
  assert.deepEqual(counts(d), before, 'no track, material or segment was added');
  assert.equal(d.validate().ok, true);
});

test('a draft with no text track at all: a clear error pointing at capcut_add_track, nothing added', () => {
  // the text template comes from the tpl-text draft, since this one has no text layer
  const d = draft('no-text-track', []);
  const before = counts(d);
  assert.throws(() => d.addText('T', { atUs: 0, durUs: US }),
    /draft "no-text-track" has no text track\. Add one first with capcut_add_track \(type: "text"\)/);
  assert.deepEqual(counts(d), before, 'no track, material or segment was added');
  // once a text track exists (what capcut_add_track does), add_text uses it
  const ti = d.addTrack('text');
  const r = d.addText('T', { atUs: 0, durUs: US });
  assert.equal(r.trackIndex, ti);
  assert.equal(r.newTrack, false);
});
