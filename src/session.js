// In-memory editing sessions: one live CapCutDraft per draft name, holding unsaved edits until save/discard.
// Kept out of server.js (which opens the stdio transport on import) so the session logic can be tested.
import { CapCutDraft } from './core.js';

const snap = d => JSON.stringify([d.content, d.meta]);

export class SessionStore {
  constructor() { this.open = new Map(); }   // name -> { draft: CapCutDraft, baseline: string, loadedAt: ISO string }

  has(name) { return this.open.has(name); }

  // the live draft for editing tools; loads it from disk (opening a session) if there is none yet
  get(name) {
    if (!this.open.has(name)) { const draft = new CapCutDraft(name); this.open.set(name, { draft, baseline: snap(draft), loadedAt: new Date().toISOString() }); }
    return this.open.get(name).draft;
  }

  // session state WITHOUT opening one: { sessionActive, dirty, loadedAt }.
  // dirty = the in-memory draft differs from what was loaded from disk when the session opened.
  status(name) {
    const e = this.open.get(name);
    if (!e) return { sessionActive: false, dirty: false, loadedAt: null };
    return { sessionActive: true, dirty: snap(e.draft) !== e.baseline, loadedAt: e.loadedAt };
  }

  // read the timeline. source "disk" always reads draft_content.json (unsaved edits are NOT in it);
  // source "session" reads the in-memory draft and never opens a session: with none it says so and returns no timeline.
  read(name, source = 'disk') {
    const st = this.status(name);
    if (source === 'session') {
      if (!st.sessionActive) return { source: 'session', ...st, timeline: null,
        note: `no active session for draft "${name}": nothing has been edited since the last save/discard (or since the server started). Read with source:"disk" to see the saved draft.` };
      return { source: 'session', ...st, ...this.open.get(name).draft.timeline() };
    }
    if (source !== 'disk') throw new Error(`source must be "session" or "disk" (got ${JSON.stringify(source)})`);
    return { source: 'disk', ...st,
      ...(st.dirty ? { note: 'this is the saved draft on disk; the active session has unsaved edits that are not shown here (read with source:"session")' } : {}),
      ...new CapCutDraft(name).timeline() };
  }

  // validate the same in-memory draft the editing tools change; with no session, validate the disk copy
  // without opening a session. The result says which one was checked.
  validate(name) {
    const st = this.status(name);
    const draft = st.sessionActive ? this.open.get(name).draft : new CapCutDraft(name);
    return { source: st.sessionActive ? 'session' : 'disk', ...st, ...draft.validate() };
  }

  save(name, opts) { const r = this.get(name).save(opts); this.open.delete(name); return r; }
  discard(name) { const had = this.open.delete(name); return { discarded: name, hadSession: had }; }
}
