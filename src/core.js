// capcut-core: read/edit CapCut desktop draft projects by cloning real templates
// out of a base draft (the only reliable way to produce valid CapCut JSON).
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { execSync } from 'child_process';

// ---- where the drafts live (override with CAPCUT_DRAFTS_DIR) ----
const STD_WIN = path.join(os.homedir(), 'AppData/Local/CapCut/User Data/Projects/com.lveditor.draft');
const STD_MAC = path.join(os.homedir(), 'Movies/CapCut/User Data/Projects/com.lveditor.draft');
const CANDIDATES = [
  process.env.CAPCUT_DRAFTS_DIR,
  'D:/Capcut/CapCut Drafts',
  STD_WIN,
  STD_MAC,
].filter(Boolean);
// pick the first candidate that exists; otherwise fall back to the OS-standard CapCut location
export const DRAFTS_DIR =
  CANDIDATES.find(d => { try { return fs.statSync(d).isDirectory(); } catch { return false; } })
  || (process.platform === 'win32' ? STD_WIN : STD_MAC);
// a draft known to contain video/text/audio layers, used to harvest templates
const TEMPLATE_DRAFT = process.env.CAPCUT_TEMPLATE_DRAFT || '0723';

const uid = () => crypto.randomUUID().toUpperCase();
// ---- lossless JSON ----
// CapCut writes int64 ids (e.g. draft_meta_info.json tm_draft_cloud_entry_id / _space_id / _user_id, 19 digits).
// Plain JSON.parse turns every number into a double, which is exact only up to 2^53-1, so a read + rewrite
// would silently round them (7712131147106353684 -> 7712131147106354000). parseJson keeps any integer outside
// the safe range as JSON.rawJSON(<original text>), which JSON.stringify writes back byte for byte. Such a value
// is a frozen object, not a number: it must be passed through, never used in arithmetic.
const LOSSLESS_JSON = (() => {
  if (typeof JSON.rawJSON !== 'function' || typeof JSON.isRawJSON !== 'function') return false;
  let src; try { JSON.parse('1', (k, v, ctx) => { src = ctx && ctx.source; return v; }); } catch { return false; }
  return src === '1';
})();
const INT_TEXT = /^-?\d+$/;
export function parseJson(text) {
  // refuse rather than round: without these APIs a rewrite would corrupt the ids
  if (!LOSSLESS_JSON) throw new Error(`this Node.js (${process.version}) lacks JSON.rawJSON / JSON.parse source text access; Node >= 22 is required to read CapCut JSON without losing precision`);
  return JSON.parse(text, (k, v, ctx) =>
    (typeof v === 'number' && !Number.isSafeInteger(v) && ctx && INT_TEXT.test(ctx.source)) ? JSON.rawJSON(ctx.source) : v);
}
export const cloneJson = o => parseJson(JSON.stringify(o));
const US = 1e6;

function probeDur(file) {
  try { return Math.round(parseFloat(execSync(`ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 "${file}"`).toString().trim()) * US); }
  catch { return 5 * US; }
}
function probeWH(file) {
  try { const [w, h] = execSync(`ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0:s=x "${file}"`).toString().trim().split('x').map(Number); return { w: w || 1920, h: h || 1080 }; }
  catch { return { w: 1920, h: 1080 }; }
}

// ---- template harvesting: pull one segment (+its material +extra_material_refs +a track) per type ----
function findMat(content, id) {
  for (const k of Object.keys(content.materials || {})) {
    if (Array.isArray(content.materials[k])) { const m = content.materials[k].find(x => x && x.id === id); if (m) return [k, m]; }
  }
  return [null, null];
}
function harvest(content) {
  const t = { tracks: {} };
  for (const track of content.tracks || []) {
    if (!t.tracks[track.type]) { const tk = cloneJson(track); tk.segments = []; t.tracks[track.type] = tk; }
    for (const seg of (track.segments || [])) {
      const [matKey, mat] = findMat(content, seg.material_id);
      if (!mat) continue;
      const type = mat.type ? mat.type : track.type;
      // audio materials carry types like "music"/"sound"/"record", so an audio template is keyed by
      // where the material lives (materials.audios on an audio track), not by mat.type
      const isAudio = matKey === 'audios' && track.type === 'audio';
      const needType = !t[type], needAudio = isAudio && !t.audio;
      if (!needType && !needAudio) continue;
      const refs = (seg.extra_material_refs || []).map(id => { const [k, m] = findMat(content, id); return m ? { k, m: cloneJson(m) } : null; }).filter(Boolean);
      const entry = () => ({ seg: cloneJson(seg), mat: cloneJson(mat), refs: cloneJson(refs), k: matKey, trackType: track.type });
      if (needType) t[type] = entry();
      if (needAudio) t.audio = entry();
    }
  }
  return t;
}

export function listDrafts() {
  let names = [];
  try { names = fs.readdirSync(DRAFTS_DIR).filter(n => { try { return fs.statSync(path.join(DRAFTS_DIR, n)).isDirectory() && fs.existsSync(path.join(DRAFTS_DIR, n, 'draft_content.json')); } catch { return false; } }); } catch {}
  return names.map(name => {
    const dir = path.join(DRAFTS_DIR, name);
    let dur = null;
    try { dur = JSON.parse(fs.readFileSync(path.join(dir, 'draft_content.json'), 'utf8')).duration / US; } catch {}
    return { name, locked: fs.existsSync(path.join(dir, '.locked')), durationSec: dur };
  });
}

// is CapCut running? (writing while open gets clobbered by autosave)
function capcutRunning() {
  if (process.platform !== 'win32') return false;
  try { return /CapCut\.exe/i.test(execSync('tasklist /FI "IMAGENAME eq CapCut.exe" /NH', { encoding: 'utf8' })); }
  catch { return false; }
}

export class CapCutDraft {
  constructor(name) {
    this.name = name;
    this.dir = path.join(DRAFTS_DIR, name);
    if (!fs.existsSync(path.join(this.dir, 'draft_content.json'))) throw new Error(`draft not found: ${name} (in ${DRAFTS_DIR})`);
    this.content = parseJson(fs.readFileSync(path.join(this.dir, 'draft_content.json'), 'utf8'));
    this.metaPath = path.join(this.dir, 'draft_meta_info.json');
    this.meta = fs.existsSync(this.metaPath) ? parseJson(fs.readFileSync(this.metaPath, 'utf8')) : null;
    // what the meta looked like when loaded: save() rewrites draft_meta_info.json only if it changed
    this._metaLoaded = this.meta ? JSON.stringify(this.meta) : null;
    this._tpl = null;
  }
  templates() {
    if (this._tpl) return this._tpl;
    let t = harvest(this.content);
    // fill any missing segment type from the template draft
    if (!t.video || (!t.text && !t.subtitle) || !t.audio) {
      try { const base = parseJson(fs.readFileSync(path.join(DRAFTS_DIR, TEMPLATE_DRAFT, 'draft_content.json'), 'utf8')); const bt = harvest(base);
        for (const k of ['video', 'audio', 'text', 'subtitle', 'image']) if (!t[k] && bt[k]) t[k] = bt[k];
        for (const k of Object.keys(bt.tracks)) if (!t.tracks[k]) t.tracks[k] = bt.tracks[k];
      } catch {}
    }
    this._tpl = t; return t;
  }
  _mats(key) { this.content.materials[key] = this.content.materials[key] || []; return this.content.materials[key]; }
  // where a just-added segment landed: index + id of its track, and whether that track was made for it
  _placed(seg, track, tracksBefore, at, dur) {
    const trackIndex = this.content.tracks.indexOf(track);
    return { segmentId: seg.id, endUs: at + dur, trackIndex, trackId: track.id, trackType: track.type, newTrack: trackIndex >= tracksBefore };
  }
  _nextRender() { let m = -1; for (const tr of this.content.tracks) for (const s of (tr.segments || [])) if ((s.render_index || 0) > m) m = s.render_index; return m + 1; }

  // ---------- read ----------
  timeline() {
    const c = this.content;
    return {
      name: this.name, durationSec: +(c.duration / US).toFixed(3), fps: c.fps,
      canvas: c.canvas_config && { w: c.canvas_config.width, h: c.canvas_config.height, ratio: c.canvas_config.ratio },
      locked: fs.existsSync(path.join(this.dir, '.locked')), capcutRunning: capcutRunning(),
      tracks: (c.tracks || []).map((tr, ti) => ({
        index: ti, id: tr.id, type: tr.type, name: tr.name, segments: (tr.segments || []).map(s => {
          const [, m] = findMat(c, s.material_id);
          return {
            id: s.id, material: m ? (m.material_name || (m.path || '').split(/[\\/]/).pop() || m.type) : null,
            atSec: +(s.target_timerange.start / US).toFixed(3), durSec: +(s.target_timerange.duration / US).toFixed(3),
            srcStartSec: +((s.source_timerange?.start || 0) / US).toFixed(3), renderIndex: s.render_index, trackRenderIndex: s.track_render_index,
          };
        }),
      })),
    };
  }

  // ---------- tracks ----------
  addTrack(type = 'video', name) {
    const tpl = this.templates().tracks[type] || this.templates().tracks.video;
    if (!tpl) throw new Error(`no track template for type ${type}`);
    const tk = cloneJson(tpl); tk.id = uid(); tk.segments = []; tk.name = name || `${type} track`; tk.is_default_name = false;
    this.content.tracks.push(tk);
    return this.content.tracks.length - 1;
  }
  // An explicit trackIndex/trackId is always honoured. Otherwise, when the time range [startUs, startUs+durUs)
  // is given, pick the first track of `type` with nothing in that range (segments that merely touch it are fine),
  // and make a new track if every one is busy, so an implicit placement never overlaps an existing segment.
  // With onAllBusy:'error', no track is ever made: it throws when every track of `type` is busy over the range,
  // or when there is no track of `type` at all. Without a range, fall back to the first track of `type`.
  _resolveTrack(opts, type, startUs, durUs, { onAllBusy = 'create' } = {}) {
    if (opts.trackIndex != null) { const tr = this.content.tracks[opts.trackIndex]; if (!tr) throw new Error(`no track at index ${opts.trackIndex}`); return tr; }
    if (opts.trackId) { const tr = this.content.tracks.find(t => t.id === opts.trackId); if (!tr) throw new Error(`no track ${opts.trackId}`); return tr; }
    const hasRange = startUs != null && durUs != null;
    const free = t => !hasRange || !(t.segments || []).some(s => {
      const a = s.target_timerange.start, b = a + s.target_timerange.duration;
      return a < startUs + durUs && startUs < b;
    });
    const tr = this.content.tracks.find(t => t.type === type && free(t)); if (tr) return tr;
    const busy = this.content.tracks.map((t, i) => t.type === type ? i : -1).filter(i => i >= 0);
    if (onAllBusy === 'error') {
      if (!busy.length) throw new Error(`draft "${this.name}" has no ${type} track. Add one first with capcut_add_track (type: "${type}"), then pass its trackIndex or call again.`);
      const s = us => +(us / US).toFixed(3);
      throw new Error(`no ${type} track is free from ${s(startUs)}s to ${s(startUs + durUs)}s (busy: track${busy.length > 1 ? 's' : ''} ${busy.join(', ')}). Pass trackIndex to choose a track, pick another time, or add a ${type} track first with capcut_add_track.`);
    }
    return this.content.tracks[this.addTrack(type)];
  }

  // ---------- add media (video/image/audio) ----------
  _addMedia(kind, file, opts) {
    if (!fs.existsSync(file)) throw new Error(`file not found: ${file}`);
    const type = kind === 'audio' ? 'audio' : (kind === 'image' ? 'photo' : 'video');
    let tpl;
    if (kind === 'audio') {
      // never fall back to a video template for audio: it would put a video material into materials.audios
      tpl = this.templates().audio;
      if (!tpl || tpl.k !== 'audios') throw new Error(`no audio template available: draft "${this.name}" has no audio clip on an audio track, and the template draft "${TEMPLATE_DRAFT}" (CAPCUT_TEMPLATE_DRAFT) has none either. Add an audio clip in CapCut first, or set CAPCUT_TEMPLATE_DRAFT to a draft that has one.`);
    } else {
      const tplType = kind === 'image' ? (this.templates().image ? 'image' : 'video') : kind;
      tpl = this.templates()[tplType] || this.templates().video;
      if (!tpl) throw new Error(`no ${kind} template available`);
    }
    const dur = opts.durUs != null ? opts.durUs : probeDur(file);
    // resolve (and type-check) the target track before touching materials, so a rejected call leaves no orphans
    const at = opts.atUs || 0;
    const tracksBefore = this.content.tracks.length;
    const track = this._resolveTrack(opts, kind === 'audio' ? 'audio' : 'video', at, dur);
    if (kind === 'audio' && track.type !== 'audio') throw new Error(`track ${this.content.tracks.indexOf(track)} is a ${track.type} track; audio can only go on an audio track`);
    const mat = cloneJson(tpl.mat); mat.id = uid(); mat.path = file.replace(/\\/g, '/'); mat.material_name = path.basename(file);
    // audio keeps the template's own CapCut type (e.g. "music"); "audio" is not a type CapCut writes for audio materials
    mat.type = kind === 'audio' ? (tpl.mat.type || 'music') : type;
    if (kind !== 'audio') { const { w, h } = probeWH(file); mat.width = w; mat.height = h; }
    mat.duration = kind === 'audio' ? probeDur(file) : (mat.duration || probeDur(file));
    ['local_material_id', 'origin_material_id', 'local_id', 'request_id', 'aigc_history_id', 'aigc_item_id'].forEach(k => { if (k in mat) mat[k] = ''; });
    // don't let a local file inherit the template's library-track identity (title, music id, category)
    if (kind === 'audio') { if ('name' in mat) mat.name = path.basename(file); ['music_id', 'category_id', 'category_name'].forEach(k => { if (k in mat) mat[k] = ''; }); }
    const matKey = kind === 'audio' ? 'audios' : (kind === 'image' ? 'videos' : 'videos'); // CapCut stores images in videos[]
    this._mats(matKey).push(mat);
    const refs = tpl.refs.map(({ k, m }) => { const c = cloneJson(m); c.id = uid(); this._mats(k).push(c); return c.id; });
    const seg = cloneJson(tpl.seg); seg.id = uid(); seg.material_id = mat.id; seg.extra_material_refs = refs;
    seg.target_timerange = { start: at, duration: dur };
    seg.source_timerange = { start: opts.srcStartUs || 0, duration: dur };
    this._applyProps(seg, opts);
    // render_index is the layer order of drawn things; audio is mixed, not stacked, and CapCut writes 0 for it
    seg.render_index = kind === 'audio' ? 0 : this._nextRender();
    seg.track_render_index = opts.trackRenderIndex != null ? opts.trackRenderIndex : (this.content.tracks.indexOf(track));
    track.segments.push(seg);
    this.content.duration = Math.max(this.content.duration || 0, at + dur);
    return this._placed(seg, track, tracksBefore, at, dur);
  }
  addVideo(file, opts = {}) { return this._addMedia('video', file, opts); }
  addImage(file, opts = {}) { return this._addMedia('image', file, opts); }
  addAudio(file, opts = {}) { return this._addMedia('audio', file, opts); }

  // ---------- text ----------
  addText(text, opts = {}) {
    // CapCut text materials are typed "text" (free text) or "subtitle" (captions); pick the template by that type
    const TEXT_TYPES = ['text', 'subtitle'];
    if (opts.textType != null && !TEXT_TYPES.includes(opts.textType)) throw new Error(`textType must be one of: ${TEXT_TYPES.join(', ')}`);
    if (opts.color != null && !/^#?[0-9a-f]{6}$/i.test(opts.color)) throw new Error(`color must be a 6-digit hex like #ffffff (got ${opts.color})`);
    const tpls = this.templates();
    const isText = x => x && x.k === 'texts';
    const available = TEXT_TYPES.filter(k => isText(tpls[k]));
    const tpl = opts.textType ? tpls[opts.textType] : (tpls.text || tpls.subtitle);
    if (!isText(tpl)) {
      if (opts.textType) throw new Error(`no "${opts.textType}" text template in draft "${this.name}" or template draft "${TEMPLATE_DRAFT}". Available text types: ${available.join(', ') || 'none'}.`);
      throw new Error('no text template found. Set CAPCUT_TEMPLATE_DRAFT to a draft that contains a text layer.');
    }
    // resolve the track over the whole [at, at+dur) range before touching materials, so a rejected call leaves no orphans
    const at = opts.atUs || 0, dur = opts.durUs || 3 * US;
    const tracksBefore = this.content.tracks.length;
    const track = this._resolveTrack(opts, 'text', at, dur, { onAllBusy: 'error' });
    if (track.type !== 'text') throw new Error(`track ${this.content.tracks.indexOf(track)} is a ${track.type} track; text can only go on a text track`);
    const mat = cloneJson(tpl.mat); mat.id = uid();
    try {
      const content = JSON.parse(mat.content);
      content.text = text;
      if (content.styles && content.styles[0]) {
        // keep the template's first style (font, shadow, stroke, ...) and stretch it over the new text;
        // other styles covered character ranges of the old text and would point past the new one
        const st = content.styles[0];
        content.styles = [st];
        st.range = [0, text.length];
        if (opts.color) {
          // change only the colour; keep the rest of the fill (render_type, alpha, ...)
          st.fill = st.fill || {}; st.fill.content = st.fill.content || {};
          st.fill.content.render_type = 'solid';
          st.fill.content.solid = { ...(st.fill.content.solid || {}), color: hexToRgb(opts.color) };
          if ('text_color' in mat) mat.text_color = '#' + opts.color.replace('#', '').toUpperCase();
        }
        if (opts.fontSize) { st.size = opts.fontSize; if ('font_size' in mat) mat.font_size = opts.fontSize; }
      }
      mat.content = JSON.stringify(content);
    } catch { mat.content = JSON.stringify({ text, styles: [{ range: [0, text.length], size: opts.fontSize || 15, fill: { content: { solid: { color: hexToRgb(opts.color || '#ffffff') } } } }] }); }
    this._mats('texts').push(mat);
    const refs = tpl.refs.map(({ k, m }) => { const c = cloneJson(m); c.id = uid(); this._mats(k).push(c); return c.id; });
    const seg = cloneJson(tpl.seg); seg.id = uid(); seg.material_id = mat.id; seg.extra_material_refs = refs;
    seg.target_timerange = { start: at, duration: dur };
    seg.source_timerange = { start: 0, duration: dur };
    this._applyProps(seg, opts);
    seg.render_index = this._nextRender();
    seg.track_render_index = opts.trackRenderIndex != null ? opts.trackRenderIndex : this.content.tracks.indexOf(track);
    track.segments.push(seg);
    this.content.duration = Math.max(this.content.duration || 0, at + dur);
    return this._placed(seg, track, tracksBefore, at, dur);
  }

  // ---------- edit existing segments ----------
  _find(segId) { for (const tr of this.content.tracks) { const s = (tr.segments || []).find(x => x.id === segId); if (s) return { tr, s }; } throw new Error(`segment not found: ${segId}`); }
  moveSegment(segId, atUs, newTrackIndex) {
    const { tr, s } = this._find(segId); const dur = s.target_timerange.duration;
    s.target_timerange.start = atUs;
    if (newTrackIndex != null && this.content.tracks[newTrackIndex]) { tr.segments = tr.segments.filter(x => x.id !== segId); this.content.tracks[newTrackIndex].segments.push(s); }
    this._recalcDuration(); return { segmentId: segId, atSec: atUs / US, durSec: dur / US };
  }
  trimSegment(segId, { atUs, durUs, srcStartUs } = {}) {
    const { s } = this._find(segId);
    if (atUs != null) s.target_timerange.start = atUs;
    if (durUs != null) { s.target_timerange.duration = durUs; s.source_timerange.duration = durUs; }
    if (srcStartUs != null) s.source_timerange.start = srcStartUs;
    this._recalcDuration(); return { segmentId: segId };
  }
  splitSegment(segId, atUs) {
    const { tr, s } = this._find(segId);
    const t0 = s.target_timerange.start, d = s.target_timerange.duration;
    if (atUs <= t0 || atUs >= t0 + d) throw new Error('split point must be inside the segment');
    const left = atUs - t0;
    const right = cloneJson(s); right.id = uid();
    // clone extra_material_refs so the two halves don't share state
    right.extra_material_refs = (s.extra_material_refs || []).map(id => { const [k, m] = findMat(this.content, id); if (!m) return id; const c = cloneJson(m); c.id = uid(); this._mats(k).push(c); return c.id; });
    s.target_timerange.duration = left; s.source_timerange.duration = left;
    right.target_timerange = { start: atUs, duration: d - left };
    right.source_timerange = { start: (s.source_timerange.start || 0) + left, duration: d - left };
    // audio halves both stay at render_index 0 (CapCut's value for audio); visual halves get a fresh layer
    if (tr.type === 'audio') { s.render_index = 0; right.render_index = 0; }
    else right.render_index = this._nextRender();
    tr.segments.push(right);
    return { left: segId, right: right.id };
  }
  deleteSegment(segId) { const { tr } = this._find(segId); tr.segments = tr.segments.filter(x => x.id !== segId); this._recalcDuration(); return { deleted: segId }; }
  setProps(segId, props = {}) { const { s } = this._find(segId); this._applyProps(s, props); return { segmentId: segId, applied: Object.keys(props) }; }
  _applyProps(seg, p) {
    seg.clip = seg.clip || { alpha: 1, flip: { horizontal: false, vertical: false }, rotation: 0, scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 } };
    if (p.scale != null) { seg.clip.scale = { x: p.scale, y: p.scale }; }
    if (p.scaleX != null) seg.clip.scale.x = p.scaleX;
    if (p.scaleY != null) seg.clip.scale.y = p.scaleY;
    if (p.posX != null) seg.clip.transform.x = p.posX;
    if (p.posY != null) seg.clip.transform.y = p.posY;
    if (p.rotation != null) seg.clip.rotation = p.rotation;
    if (p.opacity != null) seg.clip.alpha = p.opacity;
    if (p.volume != null) seg.volume = p.volume;
    if (p.visible != null) seg.visible = p.visible;
    if (p.speed != null) { seg.speed = p.speed; const spId = (seg.extra_material_refs || []).find(id => findMat(this.content, id)[0] === 'speeds'); if (spId) { const [, sp] = findMat(this.content, spId); if (sp) sp.speed = p.speed; } }
  }
  _recalcDuration() { let max = 0; for (const tr of this.content.tracks) for (const s of (tr.segments || [])) max = Math.max(max, s.target_timerange.start + s.target_timerange.duration); this.content.duration = max; }

  // escape hatch: apply a JSON-merge-style patch to content (advanced/undocumented ops)
  rawPatch(patch) { deepMerge(this.content, patch); return { ok: true }; }

  // ---------- validate ----------
  validate() {
    const c = this.content; const issues = [], warnings = [];
    const ids = new Set(); let dupMat = 0;
    for (const k of Object.keys(c.materials || {})) if (Array.isArray(c.materials[k])) for (const m of c.materials[k]) { if (ids.has(m.id)) dupMat++; ids.add(m.id); }
    if (dupMat) issues.push(`${dupMat} duplicate material id(s)`);
    let overlaps = 0;
    // render_index -> [ {start,end} ] across all VISUAL tracks. render_index is the compositing (layer) order,
    // which only means something for things that are drawn. Audio is mixed, not stacked, so audio segments are
    // left out entirely: audio x visual pairs are meaningless (CapCut itself writes render_index 0 for both the
    // main video clips and an audio clip under them), and audio x audio pairs have no "on top" either.
    const ris = new Map();
    for (const tr of c.tracks) {
      const ss = [...(tr.segments || [])].sort((a, b) => a.target_timerange.start - b.target_timerange.start);
      if (tr.type !== 'audio') for (const s of ss) { const e = { a: s.target_timerange.start, b: s.target_timerange.start + s.target_timerange.duration }; (ris.get(s.render_index) || ris.set(s.render_index, []).get(s.render_index)).push(e); }
      for (let i = 1; i < ss.length; i++) if (ss[i].target_timerange.start < ss[i - 1].target_timerange.start + ss[i - 1].target_timerange.duration) overlaps++;
    }
    // a duplicate render_index only matters if those two segments actually overlap in time
    let riClash = 0;
    for (const arr of ris.values()) for (let i = 0; i < arr.length; i++) for (let j = i + 1; j < arr.length; j++) if (arr[i].a < arr[j].b && arr[j].a < arr[i].b) riClash++;
    if (overlaps) issues.push(`${overlaps} overlapping segment(s) on a single track`);
    if (riClash) issues.push(`${riClash} overlapping segment pair(s) share a render_index (ambiguous layer order)`);
    else if (ris.size < [...ris.values()].reduce((n, a) => n + a.length, 0)) warnings.push('some non-overlapping segments share a render_index (harmless; CapCut does this for sequential clips)');
    for (const s of (c.materials?.videos || [])) if (s.path && !fs.existsSync(s.path)) issues.push(`missing media file: ${s.path}`);
    return { ok: issues.length === 0, issues, warnings };
  }

  // ---------- save ----------
  save({ force = false } = {}) {
    if (!force) {
      if (fs.existsSync(path.join(this.dir, '.locked'))) throw new Error('draft is locked (open in CapCut). Close CapCut, or pass force:true. Autosave will overwrite edits made while open.');
      if (capcutRunning()) throw new Error('CapCut is running. Close it before saving, or pass force:true.');
    }
    const v = this.validate();
    const cPath = path.join(this.dir, 'draft_content.json');
    // CapCut keeps an identical copy of the timeline at Timelines/<timeline id>/draft_content.json;
    // write both so CapCut can't load the stale copy. Only an existing copy is updated (never created).
    const tlPath = this.content.id ? path.join(this.dir, 'Timelines', String(this.content.id), 'draft_content.json') : null;
    const hasTl = !!tlPath && fs.existsSync(tlPath);
    let tlWasInSync = null;
    const prevMain = hasTl ? fs.readFileSync(cPath) : null;   // in-memory rollback source for the main file
    if (hasTl) { try { tlWasInSync = fs.readFileSync(tlPath).equals(prevMain); } catch { tlWasInSync = false; } }
    try { fs.copyFileSync(cPath, cPath + '.mcpbak'); } catch {}
    if (hasTl) fs.copyFileSync(tlPath, tlPath + '.mcpbak');   // must succeed: it is the rollback source for the copy
    const out = JSON.stringify(this.content);
    // stage both temp files first, then swap them in, so the two copies differ for as short a time as possible
    const tmp = cPath + '.tmp', tlTmp = hasTl ? tlPath + '.tmp' : null;
    try { fs.writeFileSync(tmp, out); if (hasTl) fs.writeFileSync(tlTmp, out); }
    catch (e) { for (const f of [tmp, tlTmp]) if (f) try { fs.rmSync(f, { force: true }); } catch {} throw e; }
    fs.renameSync(tmp, cPath);
    if (hasTl) {
      try { fs.renameSync(tlTmp, tlPath); }
      catch (e) {
        // the copy could not be replaced: put the main file back so the two stay identical
        try { fs.rmSync(tlTmp, { force: true }); } catch {}
        let restored = false; try { const rt = cPath + '.tmp'; fs.writeFileSync(rt, prevMain); fs.renameSync(rt, cPath); restored = true; } catch {}
        throw new Error(`could not update the timeline copy ${tlPath} (${e.message}); ${restored ? 'draft_content.json was restored to its previous content, nothing was saved' : 'WARNING: draft_content.json could NOT be restored; restore it from draft_content.json.mcpbak'}`);
      }
    }
    // draft_meta_info.json is left alone unless something changed it in memory (no tool does today):
    // rewriting it unchanged could only alter its bytes
    const metaOut = this.meta ? JSON.stringify(this.meta) : null;
    if (metaOut !== null && metaOut !== this._metaLoaded) {
      try { fs.copyFileSync(this.metaPath, this.metaPath + '.mcpbak'); } catch {}
      const mt = this.metaPath + '.tmp'; fs.writeFileSync(mt, metaOut); fs.renameSync(mt, this.metaPath);
      this._metaLoaded = metaOut;
    }
    return { saved: this.name, durationSec: +(this.content.duration / US).toFixed(3), validation: v,
      timelineCopy: hasTl ? { path: tlPath, updated: true, wasInSyncBeforeSave: tlWasInSync } : { updated: false, reason: 'no Timelines/<timeline id>/draft_content.json in this draft' } };
  }
}

// clone a whole draft folder to a new name (valid scaffolding), optionally emptied
// clone a whole draft folder (files AND subfolders such as Timelines/, Resources/) to a new name,
// then give the copy its own identity in draft_meta_info.json so CapCut doesn't confuse it with the base.
// The timeline id (draft_content.id == Timelines/<id>/ == Timelines/project.json main_timeline_id) is
// scoped to the draft folder and is kept as-is so those references stay consistent.
export function cloneDraft(base, newName, { empty = false } = {}) {
  if (typeof newName !== 'string' || !newName.trim() || newName !== path.basename(newName) || newName === '.' || newName === '..' || /[\\/:*?"<>|]/.test(newName))
    throw new Error(`invalid draft name: ${JSON.stringify(newName)} (must be a plain folder name)`);
  const src = path.join(DRAFTS_DIR, base), dst = path.join(DRAFTS_DIR, newName);
  if (!fs.existsSync(path.join(src, 'draft_content.json'))) throw new Error(`base draft not found: ${base}`);
  if (fs.existsSync(dst)) throw new Error(`draft already exists: ${newName}`);
  try {
    // recursive copy; skip CapCut's open-project lock and this tool's own backups/temp files
    const skip = new Set(['.locked']);
    fs.cpSync(src, dst, { recursive: true, errorOnExist: true, force: false,
      filter: s => { const b = path.basename(s); return !(skip.has(b) || b.endsWith('.mcpbak') || (b.endsWith('.tmp') && b.startsWith('draft_'))); } });

    const contentPath = path.join(dst, 'draft_content.json');
    const content = parseJson(fs.readFileSync(contentPath, 'utf8'));
    if (empty) {
      for (const k of Object.keys(content.materials || {})) if (Array.isArray(content.materials[k])) content.materials[k] = [];
      for (const tr of content.tracks || []) tr.segments = [];
      content.duration = 0; content.name = newName;
      const out = JSON.stringify(content);
      fs.writeFileSync(contentPath, out);
      // CapCut keeps a copy of the main timeline under Timelines/<timeline id>/; keep it in sync
      const tlPath = path.join(dst, 'Timelines', String(content.id || ''), 'draft_content.json');
      if (content.id && fs.existsSync(tlPath)) fs.writeFileSync(tlPath, out);
    }

    const metaPath = path.join(dst, 'draft_meta_info.json');
    if (fs.existsSync(metaPath)) {
      // lossless: the tm_draft_cloud_* int64 ids are copied exactly, not rounded
      const meta = parseJson(fs.readFileSync(metaPath, 'utf8'));
      const nowUs = Date.now() * 1000;
      meta.draft_name = newName;
      meta.draft_id = uid();
      meta.draft_fold_path = dst.replace(/\\/g, '/');
      if ('draft_root_path' in meta) meta.draft_root_path = DRAFTS_DIR.replace(/\\/g, '/');
      if ('tm_draft_create' in meta) meta.tm_draft_create = nowUs;
      if ('tm_draft_modified' in meta) meta.tm_draft_modified = nowUs;
      fs.writeFileSync(metaPath, JSON.stringify(meta));
    }
  } catch (e) {
    // only ever removes the folder this call just created (it did not exist before)
    try { fs.rmSync(dst, { recursive: true, force: true }); } catch {}
    throw new Error(`clone failed, partial copy removed: ${e.message}`);
  }
  return { created: newName, dir: dst };
}

function hexToRgb(hex) { const h = hex.replace('#', ''); return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255]; }
// a lossless big integer (JSON.rawJSON) is a leaf value: a patch replaces it, never merges into it
function deepMerge(t, s) { for (const k of Object.keys(s)) { if (s[k] && typeof s[k] === 'object' && !Array.isArray(s[k]) && t[k] && typeof t[k] === 'object' && !JSON.isRawJSON(t[k])) deepMerge(t[k], s[k]); else t[k] = s[k]; } return t; }

export const _us = US;
