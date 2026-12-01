import { describe, expect, it, vi } from 'vitest';
import { Notifier, newCardId, noticeKind, type NoticeClaim } from '../src/notice';
import { Poller } from '../src/poller';
import type { Bridge } from '../src/bridge';
import type { TaskPayload } from '../src/types';

// PFL-100: the assistant told the user it would post a finished task's files later, ended its turn,
// and never came back. The card now posts the one message that wakes it (the server decides whether
// and what), and its reads tell the server it can.

const URL_ = 'https://api.example.com/v1/runs/t/view';
const mk = (o: Partial<TaskPayload> = {}): TaskPayload => ({
  task_id: 't', status: 'running', title: 'T', plan: [], sections: [], live: null, estimate: null, open_ask: null,
  deliverables: [], result: null, work_ms: 0, usage: null, events: [], cursor: 3, more: false, turn: 2,
  view: { token: 'tok', expires_in_s: 1800, url: URL_ }, ...o,
});
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('noticeKind', () => {
  it('wakes the model for a finished, failed or files-asking turn, never for what the card shows the user', () => {
    expect(noticeKind(mk({ status: 'done' }))).toBe('done');
    expect(noticeKind(mk({ status: 'done', saved: { dir: 'Q3', at: '2026-12-01T00:00:00Z' } }))).toBeNull();
    expect(noticeKind(mk({ status: 'error' }))).toBe('error');
    expect(noticeKind(mk({ status: 'waiting_for_answer', open_ask: { ask_id: 'a', kind: 'files', text: 'W-2' } }))).toBe('files');
    for (const p of [mk({ status: 'stopped' }), mk({ status: 'running' }),
      mk({ status: 'waiting_for_answer', open_ask: { ask_id: 'a', kind: 'question', questions: [] } })]) {
      expect(noticeKind(p)).toBeNull();
    }
  });
});

describe('newCardId', () => {
  it('is random and fits the server pattern', () => {
    const a = newCardId();
    expect(a).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(newCardId()).not.toBe(a);
  });
});

describe('Notifier', () => {
  function rig(answers: (NoticeClaim | null)[], postOk = true) {
    const claims: [string, number, string][] = [];
    const posted: string[] = [];
    const reports: [string, number, string, string][] = [];
    const timers: { fn: () => void; ms: number }[] = [];
    const n = new Notifier({
      claim: async (id, turn, kind) => { claims.push([id, turn, kind]); return answers.shift() ?? null; },
      post: async (text) => { posted.push(text); return postOk; },
      report: async (id, turn, kind, how) => { reports.push([id, turn, kind, how]); },
      setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimer: () => {},
    });
    return { n, claims, posted, reports, timers };
  }

  it('claims once per task, turn and kind, and posts the text the server returns', async () => {
    const r = rig([{ post: true, text: 'Frontier task t has finished.' }]);
    await r.n.see(mk({ status: 'done' }));
    await r.n.see(mk({ status: 'done' })); // the next poll: already asked
    expect(r.claims).toEqual([['t', 2, 'done']]);
    expect(r.posted).toEqual(['Frontier task t has finished.']);
    expect(r.reports).toEqual([['t', 2, 'done', 'posted']]); // final on the server
    expect(r.n.broken).toBe(false);
  });

  it('posts nothing when refused or on a failure, and asks again later while the model is waiting', async () => {
    const r = rig([{ post: false, retry_s: 15 }, { post: false }]);
    await r.n.see(mk({ status: 'done' }));
    expect(r.posted).toEqual([]);
    expect(r.timers.map((t) => t.ms)).toEqual([15_000]);
    r.timers[0]!.fn();
    await tick();
    expect(r.claims).toHaveLength(2);
    expect(r.posted).toEqual([]);
    expect(r.timers).toHaveLength(1); // refused for good: no more retries
  });

  it('keeps the retry delay between polls: a poll before the timer fires asks nothing', async () => {
    const r = rig([{ post: false, retry_s: 15 }, { post: true, text: 'Frontier task t has finished.' }]);
    await r.n.see(mk({ status: 'done' }));
    for (let i = 0; i < 5; i++) await r.n.see(mk({ status: 'done' })); // polls every 1-5 s
    expect(r.claims).toHaveLength(1);
    expect(r.timers).toHaveLength(1);
    r.timers[0]!.fn(); await tick();
    expect(r.claims).toHaveLength(2);
    expect(r.posted).toEqual(['Frontier task t has finished.']);
  });

  it('a notice another card claimed is asked again, so it can be taken over if released', async () => {
    const r = rig([{ post: false, retry_s: 20 }, { post: true, text: 'Frontier task t has finished.' }]);
    await r.n.see(mk({ status: 'done' }));
    expect(r.timers.map((t) => t.ms)).toEqual([20_000]);
    r.timers[0]!.fn(); await tick();
    expect(r.posted).toEqual(['Frontier task t has finished.']);
  });

  it('asks again with backoff when the claim call itself fails, and posts once it goes through', async () => {
    const r = rig([null, null, { post: true, text: 'Frontier task t stopped with an error.' }]);
    await r.n.see(mk({ status: 'error' }));
    expect(r.timers.map((t) => t.ms)).toEqual([5_000]);
    r.timers[0]!.fn(); await tick();
    expect(r.timers.map((t) => t.ms)).toEqual([5_000, 10_000]);
    r.timers[1]!.fn(); await tick();
    expect(r.posted).toEqual(['Frontier task t stopped with an error.']);
    const failing = new Notifier({ claim: async () => { throw new Error('host down'); }, post: async () => true,
      setTimer: () => 1, clearTimer: () => {} });
    await expect(failing.see(mk({ status: 'error' }))).resolves.toBeUndefined();
  });

  it('releases a claim it could not post and stops offering to post', async () => {
    const r = rig([{ post: true, text: 'Frontier task t has finished.' }], false);
    await r.n.see(mk({ status: 'done' }));
    expect(r.reports).toEqual([['t', 2, 'done', 'not_posted']]);
    expect(r.n.broken).toBe(true);
    await r.n.see(mk({ status: 'error' })); // a broken card claims nothing more
    expect(r.claims).toHaveLength(1);
  });
});

describe('the card heartbeat on reads', () => {
  const resp = (body: unknown) => ({ status: 200, ok: true, json: async () => body }) as unknown as Response;
  function poller(fetchImpl: typeof fetch, getTask: Bridge['getTask'], card: (cur: TaskPayload) => { post: boolean; host?: string }) {
    const timers: (() => void)[] = [];
    const bridge = { getTask } as unknown as Bridge;
    const p = new Poller({ bridge, fetchImpl, card, onUpdate: () => {}, setTimer: (fn) => { timers.push(fn); return timers.length; }, clearTimer: () => {} });
    return { p, fire: async () => { timers.shift()!(); await tick(); await tick(); } };
  }

  it('rides on the direct read as query parameters', async () => {
    const f = vi.fn(async () => resp(mk()));
    const r = poller(f as unknown as typeof fetch, async () => null, () => ({ post: true, host: 'Claude Web', turn: 2 }));
    r.p.start(mk());
    await r.fire();
    expect(f).toHaveBeenCalledWith(`${URL_}?after=3&post=true&host=Claude%20Web&turn=2`, { headers: { Authorization: 'Bearer tok' } });
  });

  it('rides on the read through the host as the card arguments', async () => {
    const getTask = vi.fn(async () => mk());
    const r = poller((async () => { throw new TypeError('blocked'); }) as unknown as typeof fetch, getTask, () => ({ post: false }));
    r.p.start(mk());
    await r.fire();
    await r.fire();
    expect(getTask).toHaveBeenCalledWith('t', 3, { post: false });
  });
});
