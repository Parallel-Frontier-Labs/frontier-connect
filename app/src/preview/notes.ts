// frontier-connect/app/src/preview/notes.ts
import type { NoteOp, NotesRequest } from '../bridge';

/**
 * A client dossier's saves (living dossier phase 4). The previewed page runs in the sealed frame
 * (frame.ts: no network, and that never changes), so it cannot save its own answers. The card says
 * hello to a dossier it shows; the page then posts each read or save as a `notes` message, and the
 * card does it with the user's own sign-in (frontier_page_notes) for the file it is showing, never
 * a URL, page id or key from the page. The frame is untrusted: every message is checked here, the
 * card answers only its own frame, at most a few calls a second, and a save needs the user to
 * have used the page (sticky activation).
 */

/** A delivered client dossier: `<year> Client Dossier – <client>.html` (the engine's name). */
/** A page that saves through the card: a client dossier, or the Firm review flags settings page.
 * Case-sensitive, as the server's frontier_page_notes matches them: a name one admits the other
 * never refuses. */
export const isDossier = (name: string): boolean =>
  /^\d{4} Client Dossier [–-] .+\.html$/.test(name) || /^Firm review flags(?: \(\d+\))?\.html$/.test(name);

export type NotesMessage = { id: number; req: NotesRequest };

const KIND = /^[a-z_]{1,32}$/;
export const MAX_NOTE_OPS = 50;
export const MAX_NOTES_BYTES = 256 * 1024;

function readOp(o: unknown): NoteOp | null {
  if (!o || typeof o !== 'object') return null;
  const d = o as Record<string, unknown>;
  if (d.op !== 'set' && d.op !== 'unset') return null;
  if (typeof d.kind !== 'string' || !KIND.test(d.kind)) return null;
  if (typeof d.key !== 'string' || d.key.length === 0 || d.key.length > 200) return null;
  if (d.op === 'unset') return { op: 'unset', kind: d.kind, key: d.key };
  if (d.value === true) return { op: 'set', kind: d.kind, key: d.key, value: true };
  if (typeof d.value !== 'string' || d.value.length > 4096) return null;
  return { op: 'set', kind: d.kind, key: d.key, value: d.value };
}

/** A frame's `{type: 'frontier:frame', v: 1, kind: 'notes', id, method, bid, batch?, ops?}`, or null. */
export function readNotesMessage(data: unknown): NotesMessage | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  if (d.type !== 'frontier:frame' || d.v !== 1 || d.kind !== 'notes') return null;
  if (typeof d.id !== 'number' || !Number.isInteger(d.id) || d.id < 1 || d.id > 1e9) return null;
  const bid = typeof d.bid === 'string' && /^[A-Za-z0-9_-]{0,64}$/.test(d.bid) ? d.bid : null;
  if (bid === null) return null;
  if (d.method === 'GET') return { id: d.id, req: { method: 'GET', bid } };
  if (d.method !== 'PATCH') return null;
  if (typeof d.batch !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(d.batch)) return null;
  if (!Array.isArray(d.ops) || d.ops.length === 0 || d.ops.length > MAX_NOTE_OPS) return null;
  const ops: NoteOp[] = [];
  for (const o of d.ops) {
    const op = readOp(o);
    if (!op) return null;
    ops.push(op);
  }
  if (JSON.stringify(ops).length > MAX_NOTES_BYTES) return null;
  return { id: d.id, req: { method: 'PATCH', bid, batch: d.batch, ops } };
}

/** The page's Reload (`{type: 'frontier:reload'}`): the card refetches the file. */
export const isReload = (data: unknown): boolean =>
  !!data && typeof data === 'object' && (data as Record<string, unknown>).type === 'frontier:reload';

/** At most `n` calls per `ms` (a guard against a runaway page, not a quota). */
export function rateGate(n = 20, ms = 10_000, now: () => number = Date.now): () => boolean {
  const at: number[] = [];
  return () => {
    const t = now();
    while (at.length && t - at[0]! > ms) at.shift();
    if (at.length >= n) return false;
    at.push(t);
    return true;
  };
}
