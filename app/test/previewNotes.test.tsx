import { act, cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NotesReply } from '../src/bridge';
import { readNotesMessage } from '../src/preview/notes';
import { FIRM_CONFIRM, LINK_CONFIRM_ARM_MS, PreviewPane, type PreviewApi } from '../src/view/PreviewPane';

afterEach(cleanup);
const page = '<!doctype html><p>dossier</p>';
const dossier = { name: '2025 Client Dossier – A Client.html', path: '00 Start Here/2025 Client Dossier – A Client.html' };
const other = { name: 'Report.html', path: 'Report.html' };
const ok = (revision = 'r1'): NotesReply => ({ status: 200, json: { version: 3, entries: [], build_current: true }, after: null, revision });
const api = (notes = vi.fn(async () => ok())): PreviewApi => ({
  bytes: vi.fn(async () => ({ kind: 'ok' as const, bytes: new TextEncoder().encode(page) })),
  load: vi.fn() as unknown as PreviewApi['load'],
  openLink: vi.fn(async () => true),
  saveBytes: vi.fn(async () => true),
  notes,
});
const dl = () => ({ enabled: true, get: vi.fn(async () => ({ kind: 'opened' as const })) });

async function mount(file = dossier, a = api()) {
  const r = render(<PreviewPane file={file} files={[file]} api={a} download={dl()} onClose={() => {}} />);
  const frame = await vi.waitFor(() => { const f = r.container.querySelector('iframe'); if (!f) throw new Error('no frame'); return f; });
  const posted = vi.spyOn(frame.contentWindow!, 'postMessage');
  const send = (data: unknown, source: unknown = frame.contentWindow) =>
    act(async () => { window.dispatchEvent(new MessageEvent('message', { data, source: source as Window })); await new Promise((x) => setTimeout(x, 0)); });
  return { a, frame, posted, send };
}
const save = (id: number, ops: unknown[] = [{ op: 'set', kind: 'answer', key: 'filing_status', value: '"mfj"' }]) =>
  ({ type: 'frontier:frame', v: 1, kind: 'notes', id, method: 'PATCH', bid: 'b1', batch: 'batch-1', ops });

describe('a client dossier saves through the card', () => {
  it('relays a save for the file it shows and answers the page with the server reply', async () => {
    const { a, posted, send } = await mount();
    await send(save(7));
    expect(a.notes).toHaveBeenCalledWith(dossier.path, { method: 'PATCH', bid: 'b1', batch: 'batch-1',
      ops: [{ op: 'set', kind: 'answer', key: 'filing_status', value: '"mfj"' }] });
    expect(posted).toHaveBeenCalledWith(expect.objectContaining({ type: 'frontier:card', kind: 'notes', id: 7, status: 200 }), '*');
  });

  it('tells the page once when the file has a newer pass', async () => {
    const notes = vi.fn(async () => ok('r1'));
    const { posted, send } = await mount(dossier, api(notes));
    await send({ type: 'frontier:frame', v: 1, kind: 'notes', id: 1, method: 'GET', bid: 'b1' });
    notes.mockResolvedValue(ok('r2'));
    await send({ type: 'frontier:frame', v: 1, kind: 'notes', id: 2, method: 'GET', bid: 'b1' });
    await send({ type: 'frontier:frame', v: 1, kind: 'notes', id: 3, method: 'GET', bid: 'b1' });
    const newer = posted.mock.calls.filter(([m]) => (m as { kind?: string }).kind === 'newer');
    expect(newer).toHaveLength(1);
  });

  it("refetches the page on its Reload (a newer pass)", async () => {
    const { a, send } = await mount();
    expect(a.bytes).toHaveBeenCalledTimes(1);
    await send({ type: 'frontier:reload' });
    await vi.waitFor(() => expect(a.bytes).toHaveBeenCalledTimes(2));
  });

  it('never relays for another file, another source, or a malformed message', async () => {
    const first = await mount(other);
    await first.send(save(1));
    expect(first.a.notes).not.toHaveBeenCalled();
    cleanup();
    const { a, send } = await mount();
    await send(save(2), window);                                         // not its frame
    await send(save(3, [{ op: 'set', kind: 'answer', key: 'x', value: 5 }]));   // a non-string value
    await send({ ...save(4), method: 'DELETE' });                       // an unknown method
    expect(a.notes).not.toHaveBeenCalled();
  });

  it('reads only the fields it knows: no URL, key or page id passes', () => {
    const m = readNotesMessage({ ...save(5), url: 'https://evil.example', page: 'tax-plan', key: 'k' });
    expect(m).toEqual({ id: 5, req: { method: 'PATCH', bid: 'b1', batch: 'batch-1',
      ops: [{ op: 'set', kind: 'answer', key: 'filing_status', value: '"mfj"' }] } });
    expect(readNotesMessage({ ...save(6), ops: Array.from({ length: 51 }, () => ({ op: 'unset', kind: 'answer', key: 'a' })) })).toBeNull();
  });
});

describe('the pages that save through the card (review 2026-12-03)', () => {
  it('admits a dossier and the Firm review flags page, case-sensitively as the server does', async () => {
    const { isDossier } = await import('../src/preview/notes');
    for (const n of ['2025 Client Dossier – A Client.html', '2025 Client Dossier - A Client.html',
      'Firm review flags.html', 'Firm review flags (2).html']) expect(isDossier(n)).toBe(true);
    for (const n of ['2025 client dossier – A Client.html', 'FIRM REVIEW FLAGS.HTML', 'firm review flags.html',
      'Firm review flags (x).html', 'Firm review flags.htm', 'Report.html']) expect(isDossier(n)).toBe(false);
  });

  it('passes on only a checked firm result: saved, refused and error', async () => {
    const v = await import('valibot');
    const { PageNotes } = await import('../src/wire');
    const got = v.parse(PageNotes, { code: 200, version: 1, entries: [],
      firm: { saved: ['Rents (line 11)'], refused: { 'p1_rents.over': 'Rents: must be 0 or more' }, error: 'x', internal: 'drop me' } });
    expect(got.firm).toEqual({ saved: ['Rents (line 11)'], refused: { 'p1_rents.over': 'Rents: must be 0 or more' }, error: 'x' });
    expect(v.parse(PageNotes, { code: 200, firm: { saved: [3] } }).firm?.saved).toBeUndefined();   // a bad part is dropped
  });
});

describe("a firm-wide save waits for the user's press in the card (review 2026-12-03)", () => {
  const flags = { name: 'Firm review flags.html', path: 'firm-review-flags/Firm review flags.html' };
  const field = { op: 'set', kind: 'answer', key: 'p1_rents.over', value: '1000' };
  const commit = { op: 'set', kind: 'answer', key: '__commit__', value: '{"keys":["p1_rents.over"]}' };
  const wait = (ms: number) => act(async () => { await new Promise((x) => setTimeout(x, ms)); });

  it('holds the save, relays it whole on Save, and nothing reaches the server before', async () => {
    const { a, posted, send } = await mount(flags);
    await send(save(3, [field, commit]));
    expect(a.notes).not.toHaveBeenCalled();
    expect(screen.getByText(FIRM_CONFIRM)).toBeTruthy();
    const yes = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(yes.disabled).toBe(true);   // armed after a moment, as the link confirmation is
    await wait(LINK_CONFIRM_ARM_MS + 50);
    await act(async () => { fireEvent.click(yes); await new Promise((x) => setTimeout(x, 0)); });
    expect(a.notes).toHaveBeenCalledWith(flags.path, { method: 'PATCH', bid: 'b1', batch: 'batch-1', ops: [field, commit] });
    expect(posted).toHaveBeenCalledWith(expect.objectContaining({ kind: 'notes', id: 3, status: 200 }), '*');
  });

  it('on Cancel saves the rest of the batch without the firm-wide save', async () => {
    const { a, posted, send } = await mount(flags);
    await send(save(4, [field, commit]));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); await new Promise((x) => setTimeout(x, 0)); });
    expect(a.notes).toHaveBeenCalledWith(flags.path, { method: 'PATCH', bid: 'b1', batch: 'batch-1', ops: [field] });
    expect(posted).toHaveBeenCalledWith(expect.objectContaining({ kind: 'notes', id: 4 }), '*');
    expect(screen.queryByText(FIRM_CONFIRM)).toBeNull();
  });

  it('a save that is only the firm-wide one, cancelled, answers the page with the notes as they stand', async () => {
    const { a, posted, send } = await mount(flags);
    await send(save(5, [commit]));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); await new Promise((x) => setTimeout(x, 0)); });
    expect(a.notes).toHaveBeenCalledWith(flags.path, { method: 'GET', bid: 'b1' });
    expect(posted).toHaveBeenCalledWith(expect.objectContaining({ kind: 'notes', id: 5, status: 200 }), '*');
  });

  it('a newer request replaces the held one, even under the same page id: Save needs re-arming', async () => {
    const { a, send } = await mount(flags);
    await send(save(7, [field, commit]));
    await wait(LINK_CONFIRM_ARM_MS + 50);
    await send({ ...save(7, [commit]), batch: 'batch-2' });   // the card's own number tells them apart
    expect(a.notes).toHaveBeenCalledWith(flags.path, { method: 'PATCH', bid: 'b1', batch: 'batch-1', ops: [field] });
    const yes = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(yes.disabled).toBe(true);   // armed again for the new request only
    await wait(LINK_CONFIRM_ARM_MS + 50);
    await act(async () => { fireEvent.click(yes); await new Promise((x) => setTimeout(x, 0)); });
    expect(a.notes).toHaveBeenLastCalledWith(flags.path, { method: 'PATCH', bid: 'b1', batch: 'batch-2', ops: [commit] });
  });

  it('a save sent in parts is held as one and cancelled whole', async () => {
    const { a, send } = await mount(flags);
    const part2 = { ...commit, key: '__commit__.2' };
    await send(save(9, [field, commit, part2]));
    expect(a.notes).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); await new Promise((x) => setTimeout(x, 0)); });
    expect(a.notes).toHaveBeenCalledWith(flags.path, { method: 'PATCH', bid: 'b1', batch: 'batch-1', ops: [field] });
  });

  it('a dossier save is never held', async () => {
    const { a, send } = await mount();
    await send(save(6, [field]));
    expect(a.notes).toHaveBeenCalled();
    expect(screen.queryByText(FIRM_CONFIRM)).toBeNull();
  });
});
