#!/usr/bin/env node
// capcut-mcp: MCP stdio server exposing CapCut draft-editing tools.
// Editing tools accumulate in an in-memory session (open -> edit -> edit -> save);
// nothing touches disk until capcut_save. All times are in SECONDS at the tool boundary.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { cloneDraft, listDrafts, DRAFTS_DIR } from './core.js';
import { SessionStore } from './session.js';
import { serverInfo } from './server-info.js';

const US = 1e6;
const sessions = new SessionStore();          // name -> live CapCutDraft (unsaved edits)
const get = name => sessions.get(name);       // editing tools: opens a session on first use
const ok = obj => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });
const err = e => ({ content: [{ type: 'text', text: 'ERROR: ' + (e && e.message || e) }], isError: true });
const wrap = fn => async (a) => { try { return ok(await fn(a)); } catch (e) { return err(e); } };
const sec = v => v == null ? undefined : Math.round(v * US);

// media-placement option shape shared by add_video/image/audio
const placeOpts = {
  atSec: z.number().describe('start time on the timeline, seconds'),
  durSec: z.number().optional().describe('duration (default: full media length)'),
  srcStartSec: z.number().optional().describe('in-point inside the source file, seconds'),
  trackIndex: z.number().int().optional().describe('target track (index in the tracks list), always honoured. If omitted: the first track of the right type (audio for add_audio, video for add_video/add_image) that is free over [atSec, atSec+duration] is used, and a new track is made if none is'),
  trackRenderIndex: z.number().int().optional().describe('layer order; higher = on top'),
  scale: z.number().optional(), posX: z.number().optional(), posY: z.number().optional(),
  rotation: z.number().optional(), opacity: z.number().optional(), volume: z.number().optional(), speed: z.number().optional(),
};
const optsFrom = a => ({ atUs: sec(a.atSec), durUs: sec(a.durSec), srcStartUs: sec(a.srcStartSec),
  trackIndex: a.trackIndex, trackRenderIndex: a.trackRenderIndex, scale: a.scale, posX: a.posX, posY: a.posY,
  rotation: a.rotation, opacity: a.opacity, volume: a.volume, speed: a.speed });

const s = new McpServer({ name: 'capcut', version: '0.1.0' });

s.tool('capcut_server_info', 'Identify which code this MCP server process started with. Returns pid, processStartedAt, the git commit/branch and loaded* SHA-256 hashes of src/core.js (and the other src modules). loaded* is a snapshot of the files read from disk when the process STARTED, right after its modules were imported; it is not read from the code in Node\'s memory, and a file written in the small window between the import and the snapshot would not be reflected. Node does not reload modules, so the snapshot is the reference for spotting a stale server whose files changed later (those edits need a restart). loadedCoreSha256 is the raw file; loadedCoreNormalizedSha256 is the same with CRLF turned into LF, compared with src/core.js from the commit (commitCoreNormalizedSha256): coreMatchesCommit is true only if they are equal (null if it could not be compared). currentDisk re-reads the files now; matchesLoaded:false / warning means this process is stale. Read-only: never opens a session or touches drafts.',
  {}, wrap(async () => serverInfo()));

s.tool('capcut_list_drafts', `List CapCut drafts in ${DRAFTS_DIR} with duration and lock status.`, {}, wrap(async () => ({ draftsDir: DRAFTS_DIR, drafts: listDrafts() })));

s.tool('capcut_read_timeline', 'Read a draft: canvas, fps, tracks (index, id) and every segment (id, media, times, layer). Read-only, never opens a session. source "disk" (default) reads the saved draft_content.json, which does NOT include unsaved session edits; source "session" reads the in-memory session (what capcut_validate/capcut_save see) and, if there is no active session, says so instead of loading one. Every result has source, sessionActive and dirty (session has unsaved edits).',
  { draft: z.string(), source: z.enum(['disk', 'session']).optional().describe('"disk" (default): saved file; "session": in-memory edits, not yet saved') },
  wrap(async ({ draft, source }) => sessions.read(draft, source || 'disk')));

s.tool('capcut_clone_draft', 'Copy a draft folder to a new name (valid scaffolding). empty:true clears all clips/tracks for a fresh build.',
  { base: z.string(), newName: z.string(), empty: z.boolean().optional() },
  wrap(async ({ base, newName, empty }) => cloneDraft(base, newName, { empty: !!empty })));

s.tool('capcut_add_video', 'Add a video clip at a time on a track. Session edit; call capcut_save to persist.',
  { draft: z.string(), file: z.string(), ...placeOpts },
  wrap(async (a) => get(a.draft).addVideo(a.file, optsFrom(a))));

s.tool('capcut_add_image', 'Add an image at a time on a track.',
  { draft: z.string(), file: z.string(), ...placeOpts },
  wrap(async (a) => get(a.draft).addImage(a.file, optsFrom(a))));

s.tool('capcut_add_audio', 'Add an audio clip at a time on a track. Like the other add_* tools, returns segmentId, endUs and where it landed: trackIndex, trackId, trackType, newTrack (true if a track was created for it).',
  { draft: z.string(), file: z.string(), ...placeOpts },
  wrap(async (a) => get(a.draft).addAudio(a.file, optsFrom(a))));

s.tool('capcut_add_text', 'Add a text overlay, cloned from an existing text of the chosen type (keeps its font, shadow, stroke and animations). Requires a text template (a draft with a text layer; see CAPCUT_TEMPLATE_DRAFT). Unlike the media add_* tools it never creates a track: without trackIndex it uses the first text track free over [atSec, atSec+durSec] (durSec defaults to 3), and errors if none is free or the draft has no text track (add one with capcut_add_track first). Returns segmentId, endUs, trackIndex, trackId, trackType, newTrack.',
  { draft: z.string(), text: z.string(), atSec: z.number(), durSec: z.number().optional(),
    textType: z.enum(['text', 'subtitle']).optional().describe('template kind: "text" (free text) or "subtitle" (caption). Default: text, else subtitle'),
    fontSize: z.number().optional(), color: z.string().optional().describe('hex e.g. #ffffff'),
    posX: z.number().optional(), posY: z.number().optional(),
    trackIndex: z.number().int().optional().describe('target text track (index in the tracks list), always honoured even if it overlaps. If omitted: the first text track free over the whole range; no track is ever created') },
  wrap(async (a) => get(a.draft).addText(a.text, { atUs: sec(a.atSec), durUs: sec(a.durSec), textType: a.textType, fontSize: a.fontSize, color: a.color, posX: a.posX, posY: a.posY, trackIndex: a.trackIndex })));

s.tool('capcut_add_track', 'Add a new track (video | audio | text | sticker).',
  { draft: z.string(), type: z.enum(['video', 'audio', 'text', 'sticker']).optional(), name: z.string().optional() },
  wrap(async ({ draft, type, name }) => ({ trackIndex: get(draft).addTrack(type || 'video', name) })));

s.tool('capcut_move_segment', 'Move a segment to a new start time and optionally another track.',
  { draft: z.string(), segmentId: z.string(), atSec: z.number(), trackIndex: z.number().int().optional() },
  wrap(async ({ draft, segmentId, atSec, trackIndex }) => get(draft).moveSegment(segmentId, sec(atSec), trackIndex)));

s.tool('capcut_trim_segment', 'Change a segment start / duration / source in-point (seconds).',
  { draft: z.string(), segmentId: z.string(), atSec: z.number().optional(), durSec: z.number().optional(), srcStartSec: z.number().optional() },
  wrap(async ({ draft, segmentId, atSec, durSec, srcStartSec }) => get(draft).trimSegment(segmentId, { atUs: sec(atSec), durUs: sec(durSec), srcStartUs: sec(srcStartSec) })));

s.tool('capcut_split_segment', 'Split a segment into two at a timeline time.',
  { draft: z.string(), segmentId: z.string(), atSec: z.number() },
  wrap(async ({ draft, segmentId, atSec }) => get(draft).splitSegment(segmentId, sec(atSec))));

s.tool('capcut_delete_segment', 'Remove a segment.',
  { draft: z.string(), segmentId: z.string() }, wrap(async ({ draft, segmentId }) => get(draft).deleteSegment(segmentId)));

s.tool('capcut_set_props', 'Set transform / opacity / volume / speed / visibility on a segment.',
  { draft: z.string(), segmentId: z.string(), scale: z.number().optional(), scaleX: z.number().optional(), scaleY: z.number().optional(),
    posX: z.number().optional(), posY: z.number().optional(), rotation: z.number().optional(), opacity: z.number().optional(),
    volume: z.number().optional(), speed: z.number().optional(), visible: z.boolean().optional() },
  wrap(async (a) => get(a.draft).setProps(a.segmentId, a)));

s.tool('capcut_raw_patch', 'Advanced escape hatch: deep-merge a JSON patch into draft_content (undocumented ops). Use with care.',
  { draft: z.string(), patch: z.record(z.any()) }, wrap(async ({ draft, patch }) => get(draft).rawPatch(patch)));

s.tool('capcut_validate', 'Check the draft for overlaps, duplicate ids/render_index, missing media. With an active session it checks that in-memory draft (the same one capcut_read_timeline source:"session" shows and capcut_save writes); with none it checks the saved draft on disk without opening a session. The result has source, sessionActive and dirty.',
  { draft: z.string() }, wrap(async ({ draft }) => sessions.validate(draft)));

s.tool('capcut_save', 'Write session edits to disk: draft_content.json and its Timelines/<timeline id>/ copy, kept identical (backs up .mcpbak, validates). Refuses if CapCut is open unless force:true.',
  { draft: z.string(), force: z.boolean().optional() },
  wrap(async ({ draft, force }) => sessions.save(draft, { force: !!force })));

s.tool('capcut_discard', 'Drop unsaved session edits; the next edit reloads the draft from disk.',
  { draft: z.string() }, wrap(async ({ draft }) => sessions.discard(draft)));

const transport = new StdioServerTransport();
await s.connect(transport);
process.stderr.write(`[capcut-mcp] ready. drafts: ${DRAFTS_DIR}\n`);
