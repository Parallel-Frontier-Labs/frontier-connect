import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { AnswerOutcome, Answers, Bridge, DeleteOutcome, DownloadOutcome, ListQuery, NotesRequest, Stale } from './bridge';
import { cardClass } from './format';
import { Generations, type Guarded, type Tag } from './generation';
import { createHostBridge, LINK_FAILED, LIST_FAILED, systemTheme } from './hostBridge';
import { appendPage, type ListPayload } from './list';
import { BrowserFeed, postControl, postInput, sendHostReport, type FrameSource } from './browserFeed';
import { Notifier, newCardId } from './notice';
import type { BrowserApi, Transport } from './view/BrowserPreview';
import { Poller } from './poller';
import { Card, DISPLAY_MODE_WAIT_MS, type AnswerApi } from './view/Card';
import { DeletedCard } from './view/Deleted';
import { FullView } from './view/FullView';
import type { PromptState } from './view/PromptBlock';
import type { StripApi } from './view/Strip';
import { AddFiles } from './view/AddFiles';
import { Skeleton, skeletonKind } from './view/Skeleton';
import type { FontsOutcome } from './fonts';
import { NO_UPLOADS, type UploadApi } from './view/UploadPanel';
import type { AddFilesPayload } from './upload/addFiles';
import { sendFiles } from './upload/transfer';
import type { DownloadApi } from './view/Files';
import { TaskList, type ListActions } from './view/TaskList';
import { TERMINAL, type TaskPayload } from './types';
import { NO_PREVIEW, type PreviewGate } from './view/PreviewPane';
import { fetchPrompt } from './promptFetch';
import { fetchFileBytes } from './preview/fetchFile';
import { loadViewer, viewersAvailable } from './preview/loader';

/** How long the host gets to open a download link before the card shows the link itself. */
export const OPEN_LINK_WAIT_MS = 5000;

/** `p`, or `fallback` once `ms` pass or it rejects. */
function within<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      () => { clearTimeout(t); resolve(fallback); },
    );
  });
}

/** `p`, or false once `ms` pass or it rejects. */
function withTimeout(p: Promise<boolean>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      () => { clearTimeout(t); resolve(false); },
    );
  });
}

export const OPEN_FAILED = "Couldn't open the task. Try again, or ask in the chat.";
export const TASK_DELETED = 'This task was deleted.';
export const SEARCH_UNAVAILABLE = "Search isn't available yet. Ask in the chat to find a task.";
const STALE: Stale = { kind: 'stale' };

/**
 * What the card shows: a task (from a task tool result, or opened from the list), the list of the
 * user's tasks, or a note that the task shown was deleted. The list state (filters, loaded rows,
 * scroll) lives here, so "← All tasks" comes back to exactly where the user was.
 *
 * Every server call goes through `gens.run` (see generation.ts), so a result that arrives after the
 * card moved on is dropped; and every result passes the `deleted` filter, so a task deleted from
 * the card never comes back from a late read.
 */
type Mode = { kind: 'task'; fromList: boolean } | { kind: 'list'; back?: boolean } | { kind: 'add' } | { kind: 'deleted'; fromList: boolean }
  | { kind: 'full'; from: 'list' | 'task' };

export function Root({ makeBridge = () => createHostBridge(), fonts = null }: {
  makeBridge?: () => Bridge;
  /** startFonts(): the card stays a skeleton until it settles. Null: nothing to wait for. */
  fonts?: Promise<FontsOutcome> | null;
}) {
  const [payload, setPayload] = useState<TaskPayload | null>(null);
  const [add, setAdd] = useState<AddFilesPayload | null>(null);
  const [list, setListState] = useState<ListPayload | null>(null);
  const [mode, setMode] = useState<Mode>({ kind: 'task', fromList: false });
  // The first frame paints before the host bridge exists: start from the system setting, not light.
  const [theme, setTheme] = useState<'light' | 'dark'>(systemTheme);
  const [embedded, setEmbedded] = useState(true);
  const [connectFailed, setConnectFailed] = useState(false);
  const [fontsIn, setFontsIn] = useState(fonts === null);
  const [tool, setTool] = useState<string | undefined>(undefined);
  const [canAnswer, setCanAnswer] = useState(false);
  const poller = useRef<Poller | null>(null);
  const bridgeRef = useRef<Bridge | null>(null);
  const taskRef = useRef<string | null>(null);
  const backTo = useRef<{ scrollY: number; taskId: string } | null>(null);
  const gens = useRef(new Generations()).current;
  const deleted = useRef(new Set<string>()).current;
  // The tag the current poll session runs under: poll results from an older view are dropped.
  const pollTag = useRef<Tag>(gens.tag());
  // The task on screen right now (null on the list or the deleted note): answers are tied to it.
  const shownTask = useRef<string | null>(null);
  // Remounts the list view when the host sends a fresh list (resets its menus and spinners).
  const [listEpoch, setListEpoch] = useState(0);
  // Display modes the host offers (the browser preview's Full screen button).
  const [modes, setModes] = useState<readonly string[] | undefined>(undefined);
  const [displayMode, setDisplayMode] = useState('inline');
  // The Poller's transport: false once the host blocks the card's own requests (bridge only).
  const [transport, setTransport] = useState<Transport>('direct');
  // One host report per card mount, once the handshake is done and a view token is known.
  const hostReady = useRef(false);
  const reported = useRef(false);
  // The full-screen list (spec 2026-11-07): the task open in its pane, that task's prompt, and the
  // chat's own task to come back to when the view was opened from a finished card's strip.
  const [fullSel, setFullSel] = useState<string | null>(null);
  const fullSelRef = useRef<string | null>(null);
  const [prompt, setPrompt] = useState<PromptState>({ kind: 'none' });
  const [paneNote, setPaneNote] = useState<string | null>(null);
  const origin = useRef<TaskPayload | null>(null);
  const modeRef = useRef<Mode>(mode);
  modeRef.current = mode;
  const listRef = useRef<ListPayload | null>(null);
  listRef.current = list;
  const exitRef = useRef<(ask: boolean) => void>(() => {});
  // Full-view transitions read the mode before the next render: keep the ref in step at once.
  const setModeNow = (m: Mode) => {
    modeRef.current = m;
    setMode(m);
  };

  /** Rows of deleted tasks never come back, whichever response carries them. */
  const clean = (l: ListPayload): ListPayload => {
    const items = l.items.filter((i) => !deleted.has(i.task_id));
    const gone = l.items.length - items.length;
    return gone ? { ...l, items, total: Math.max(0, l.total - gone), shown: Math.max(0, l.shown - gone) } : l;
  };
  const setList = (next: ListPayload | ((prev: ListPayload | null) => ListPayload | null)) =>
    setListState((prev) => {
      const v = typeof next === 'function' ? next(prev) : next;
      return v ? clean(v) : v;
    });

  const startPoll = (p: TaskPayload) => {
    pollTag.current = gens.tag();
    poller.current?.start(p);
  };
  const stopPoll = () => poller.current?.stop();

  useEffect(() => {
    const bridge = makeBridge();
    bridgeRef.current = bridge;
    // The poller's own reads go through the same guard: a fetch or get_task that settles after
    // the card moved on is reported as nothing new.
    const guardedBridge: Bridge = {
      ...bridge,
      getTask: async (id, after, card) => {
        const r = await gens.runInView(() => bridge.getTask(id, after, card), pollTag.current);
        return r.stale ? null : r.value;
      },
    };
    const guardedFetch: typeof fetch = async (...a) => {
      const r = await gens.runInView(() => fetch(...a), pollTag.current);
      return r.stale ? ({ status: 409, ok: false, json: async () => null } as unknown as Response) : r.value;
    };
    // Poller.start merges each payload into the previous one (state.merge), keeps the
    // transport for the same task and resets it for a new task_id; restarting is safe.
    const report = () => {
      const view = p.view();
      // A host that blocks the card's own requests (bridge-only) would refuse this one too.
      if (reported.current || !hostReady.current || !view || !bridge.hostInfo || p.mode === 'bridge') return;
      reported.current = true;
      void sendHostReport(view, bridge.hostInfo());
    };
    // PFL-100: the card's own task and turn (its tool result's). Only for those does it post the one
    // message that wakes the model when the task finishes or needs files; older cards stay quiet.
    let own: { task: string; turn: number } | null = null;
    const cardId = newCardId(); // this card's claims; a reload is a new card (the lease covers it)
    const notifier = new Notifier({
      claim: (id, turn, kind) => bridge.claimNotice?.(id, turn, kind, cardId) ?? Promise.resolve(null),
      post: (text) => bridge.sendMessage?.(text) ?? Promise.resolve(false),
      report: (id, turn, kind, how) => bridge.claimNotice?.(id, turn, kind, cardId, how) ?? Promise.resolve(null),
    });
    // The heartbeat on each read: post=true only from the card that would post, i.e. one showing
    // its own task at its own turn, on a host that lets it, whose posts have not failed. Every other
    // read still says it is the card's (post=false), never the model's (PFL-100 review).
    const canNotify = (cur: TaskPayload): boolean =>
      !!own && cur.task_id === own.task && (cur.turn ?? 1) === own.turn && !notifier.broken
      && !!bridge.cardInfo?.().post;
    const p = new Poller({
      onMode: (m) => setTransport(m === 'direct' ? 'direct' : p.everDirect ? 'reconnecting' : 'blocked'),
      bridge: guardedBridge,
      fetchImpl: guardedFetch,
      card: (cur) => {
        const info = bridge.cardInfo?.();
        const post = canNotify(cur);
        return { ...(info?.host ? { host: info.host } : {}), post, ...(post && own ? { turn: own.turn } : {}) };
      },
      onUpdate: (next) => {
        // Only a navigation ends a poll session; a list query (a search beside the pane) does not.
        if (pollTag.current.view !== gens.view) return;
        if (deleted.has(next.task_id)) {
          p.stop();
          // In the full view the pane handles a deleted task itself; the view stays.
          setMode((m) => (m.kind === 'full' ? m : { kind: 'deleted', fromList: (m.kind === 'task' || m.kind === 'deleted') && m.fromList }));
          return;
        }
        taskRef.current = next.task_id;
        setPayload(next);
        report();
        if (canNotify(next)) {
          void notifier.see(next);
        }
      },
    });
    poller.current = p;
    bridge.onPayload((next) => {
      gens.bumpView();
      setTheme(bridge.theme());
      if (deleted.has(next.task_id)) {
        p.stop();
        setMode({ kind: 'deleted', fromList: false });
        return;
      }
      setMode({ kind: 'task', fromList: false });
      own = { task: next.task_id, turn: next.turn ?? 1 };
      startPoll(next);
    });
    bridge.onList((next) => {
      origin.current = null; // a list the host shows is not the strip's: no way back to a card
      gens.bumpView();
      gens.bumpQuery();
      setTheme(bridge.theme());
      p.stop();
      setListEpoch((e) => e + 1);
      setList(next);
      setMode({ kind: 'list' });
    });
    bridge.onAddFiles?.((next) => {
      gens.bumpView();
      setTheme(bridge.theme());
      p.stop();
      setAdd(next);
      setMode({ kind: 'add' });
    });
    bridge.onThemeChange(setTheme);
    const frame = () => setEmbedded(bridge.embedded ? bridge.embedded() : true);
    bridge.onEmbeddedChange?.(setEmbedded);
    bridge.onConnectError(() => setConnectFailed(true));
    const readModes = () => {
      setModes(bridge.displayModes?.());
      const now = bridge.displayMode?.() ?? 'inline';
      setDisplayMode(now);
      // The host left full screen on its own (its close button): the full list closes with it.
      if (modeRef.current.kind === 'full' && now !== 'fullscreen') exitRef.current(false);
    };
    bridge.onDisplayModeChange?.(readModes);
    bridge.onReady(() => {
      hostReady.current = true;
      setTool(bridge.toolName?.());
      readModes();
      report();
      setTheme(bridge.theme());
      frame();
      setCanAnswer(bridge.canCallTools());
    });
    setTheme(bridge.theme());
    frame();
    return () => {
      p.stop();
      notifier.stop();
    };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    if (!fonts) return;
    let live = true;
    void fonts.then((how) => {
      if (!live) return;
      // Shown without the fonts: keep the system fonts for good, so a late font cannot re-wrap the card.
      if (how === 'timeout') document.documentElement.classList.add('fc-sysfont');
      setFontsIn(true);
    });
    return () => { live = false; };
  }, []);

  // Back on the list: restore the scroll position and put focus on the row that was opened.
  useEffect(() => {
    const b = backTo.current;
    if (mode.kind !== 'list' || !b) return;
    backTo.current = null;
    try {
      window.scrollTo(0, b.scrollY);
    } catch {
      /* jsdom and some hosts: no scrolling */
    }
    const row = Array.from(document.querySelectorAll<HTMLElement>('.fc-row')).find((el) => el.dataset.task === b.taskId);
    row?.querySelector<HTMLButtonElement>('.fc-rt')?.focus();
  }, [mode]);

  const answer: AnswerApi = useMemo(
    () => ({
      enabled: canAnswer,
      async send(askId: string, answers: Answers): Promise<AnswerOutcome | Stale> {
        const b = bridgeRef.current;
        const taskId = taskRef.current;
        if (!b || !taskId) return { kind: 'failed', message: 'Reply in the chat to answer.' };
        // Answers are judged by task, not by the view generation: a host result for the same task
        // (the model re-reading it, a reconnect) bumps the view but must not drop this answer.
        // Stale only when the card no longer shows this task, or it was deleted.
        const out = await b.answer(taskId, askId, answers);
        if (shownTask.current !== taskId || deleted.has(taskId)) return STALE;
        // The answer result carries the task's fresh state: fold it in and keep polling.
        if (out.kind !== 'failed' && out.payload && out.payload.task_id === taskId && !deleted.has(taskId)) startPoll(out.payload);
        return out;
      },
    }),
    [canAnswer],
  );

  const download: DownloadApi = useMemo(
    () => ({
      enabled: canAnswer,
      async get(path: string | null): Promise<DownloadOutcome | Stale> {
        const b = bridgeRef.current;
        const taskId = taskRef.current;
        if (!b || !taskId) return { kind: 'failed', message: LINK_FAILED };
        if (deleted.has(taskId)) return STALE;
        // Through the guard, judged by task like answers: a link that arrives after the card shows
        // another task (or the list), or after the task was deleted, is dropped and never opened. A
        // host result for the same task (the model re-reading it) does not drop it.
        const gone = () => shownTask.current !== taskId || deleted.has(taskId);
        const r = await gens.run(() => b.fileLink(taskId, path));
        if (gone()) return STALE;
        if (r.value.kind === 'failed' && r.value.gone && modeRef.current.kind === 'task') {
          markGone(taskId);
          return STALE;
        }
        if (r.value.kind === 'failed') return r.value;
        const { url, name } = r.value;
        // A host that never answers (a confirm dialog left open) or rejects: show the link itself.
        const opened = await gens.run(() => withTimeout(b.openLink(url), OPEN_LINK_WAIT_MS));
        if (gone()) return STALE;
        return opened.value ? { kind: 'opened' } : { kind: 'link', url, name };
      },
    }),
    [canAnswer],
  );

  const upload: UploadApi = useMemo(() => {
    const b = bridgeRef.current;
    if (!canAnswer || !b?.uploadTicket) return NO_UPLOADS;
    return {
      enabled: true,
      send: (taskId, files, onProgress, instruction) =>
        sendFiles(files, { fetch: (...a) => fetch(...a), ticket: () => b.uploadTicket!(taskId, instruction) }, onProgress),
      tell: (text) => (b.sendMessage ? b.sendMessage(text) : Promise.resolve(false)),
    };
  }, [canAnswer]);

  /** The Poller's view token, for the browser frame feed and input. */
  const frameSource = (): FrameSource | null => {
    const p = poller.current;
    return p ? { view: () => p.view(), renewToken: () => p.renewToken(), bridgeOnly: () => p.mode === 'bridge' } : null;
  };

  const browser: BrowserApi = useMemo(
    () => ({
      modes,
      mode: displayMode,
      feed(onFrame, onStatus) {
        const source = frameSource();
        return source ? new BrowserFeed({ source, onFrame, onStatus }) : null;
      },
      async input(taskId, events) {
        const source = frameSource();
        return source ? postInput(source, taskId, events) : 'failed';
      },
      async control(taskId) {
        const source = frameSource();
        return source ? postControl(source, taskId) : 'failed';
      },
      refresh: () => poller.current?.poke(),
      transport: () => transport,
      ...(canAnswer && bridgeRef.current?.stopTask
        ? {
            async stop() {
              const b = bridgeRef.current;
              const taskId = taskRef.current;
              if (!b?.stopTask || !taskId) return false;
              const ok = await b.stopTask(taskId);
              if (ok) poller.current?.poke();
              return ok;
            },
          }
        : {}),
      container: () => bridgeRef.current?.hostInfo?.().container,
      async requestDisplayMode(mode) {
        const b = bridgeRef.current;
        return b?.requestDisplayMode ? b.requestDisplayMode(mode) : (b?.displayMode?.() ?? 'inline');
      },
    }),
    [modes, displayMode, canAnswer, transport],
  );

  // The full-screen file preview: on any host that offers full screen, forwards the card's tool
  // calls (the file link) and where the viewers can load. Codex offers full screen but gives an
  // app no way to open a file in its own viewer, so this is its only preview. A host
  // without full screen keeps a plain click, and one that refuses it falls back to a download.
  const preview: PreviewGate = useMemo(() => {
    const b = bridgeRef.current;
    const enabled = canAnswer && !!modes?.includes('fullscreen') && viewersAvailable();
    if (!b || !enabled) return { ...NO_PREVIEW, mode: displayMode };
    return {
      enabled, mode: displayMode,
      open: async () => (await (b.requestDisplayMode?.('fullscreen') ?? Promise.resolve('inline'))) === 'fullscreen',
      close: async () => { await b.requestDisplayMode?.('inline'); },
      api: {
        bytes: (path) => fetchFileBytes((p) => b.fileLink(taskRef.current ?? '', p), path),
        load: loadViewer,
        openLink: (url) => withTimeout(b.openLink(url), OPEN_LINK_WAIT_MS).catch(() => false),
        saveBytes: (name, mime, base64) => (b.downloadFile ? b.downloadFile(name, mime, base64) : Promise.resolve(false)),
        ...(b.pageNotes ? { notes: (path: string, req: NotesRequest) => b.pageNotes!(taskRef.current ?? '', path, req) } : {}),
      },
      safeArea: b.safeArea?.(),
    };
  }, [canAnswer, modes, displayMode]);

  const actions: ListActions = useMemo(
    () => ({
      enabled: canAnswer,
      async query(q: ListQuery, append: boolean): Promise<string | null> {
        const b = bridgeRef.current;
        if (!b) return LIST_FAILED;
        gens.bumpQuery();
        const r = await gens.run(() => b.listTasks(q));
        // Superseded by a newer request, a navigation or a new list from the host: drop it silently.
        if (r.stale) return null;
        const out = r.value;
        if (out.kind === 'failed') return out.message;
        // An older server ignores `query`: its unfiltered rows must not pass for search results.
        if (q.query && !out.list.searchable) return SEARCH_UNAVAILABLE;
        setList((prev) => (append && prev ? appendPage(prev, out.list) : { ...out.list, org: out.list.org ?? prev?.org ?? null }));
        return null;
      },
      async open(taskId: string): Promise<string | null> {
        const b = bridgeRef.current;
        if (!b) return OPEN_FAILED;
        if (deleted.has(taskId)) return TASK_DELETED;
        gens.bumpView();
        let r: Guarded<TaskPayload | null>;
        try {
          r = await gens.run(() => b.getTask(taskId, 0));
        } catch {
          r = { stale: false, value: null };
        }
        // The user opened another task, went back, or the host showed something else meanwhile.
        if (r.stale) return null;
        if (deleted.has(taskId)) return TASK_DELETED;
        const p = r.value;
        if (!p || p.task_id !== taskId) return OPEN_FAILED;
        backTo.current = { scrollY: typeof window.scrollY === 'number' ? window.scrollY : 0, taskId };
        setMode({ kind: 'task', fromList: true });
        startPoll(p);
        return null;
      },
      async remove(taskId: string): Promise<DeleteOutcome | Stale> {
        const b = bridgeRef.current;
        if (!b) return { kind: 'failed', message: "Couldn't delete the task. Try again." };
        const r = await gens.run(() => b.deleteTask(taskId));
        // A deletion is a fact whenever it lands: remember it (even when stale), so no later list,
        // detail or poll result brings the task back. setList re-applies the filter to the rows.
        if (r.value.kind === 'deleted') {
          deleted.add(taskId);
          setList((prev) => prev);
        }
        // The outcome is local to the row: a failure is shown even if a filter change or page load
        // happened meanwhile (the row is still on screen); a stale success removes the row as usual.
        return r.value;
      },
      ...(canAnswer && modes?.includes('fullscreen') && bridgeRef.current?.requestDisplayMode
        ? { expand: () => void expand('list') }
        : {}),
    }),
    [canAnswer, modes],
  );

  /** The chat card's task no longer exists (deleted elsewhere): show the deleted card. */
  const markGone = (taskId: string) => {
    deleted.add(taskId);
    stopPoll();
    setList((prev) => prev);
    setMode({ kind: 'deleted', fromList: false });
  };

  /** Open `taskId` in the full view's pane (null: none): its payload (polled) and its prompt. */
  const selectInFull = async (taskId: string | null) => {
    const b = bridgeRef.current;
    fullSelRef.current = taskId;
    setFullSel(taskId);
    setPaneNote(null);
    setPrompt({ kind: 'none' });
    gens.bumpView();
    stopPoll();
    if (!b || !taskId) return;
    if (deleted.has(taskId)) {
      setPaneNote(TASK_DELETED);
      return;
    }
    setPrompt({ kind: 'loading' });
    const still = () => fullSelRef.current === taskId && modeRef.current.kind === 'full' && !deleted.has(taskId);
    let r: Guarded<TaskPayload | null>;
    try {
      // Stale only if the view moved: a search beside the pane must not stop it loading.
      r = await gens.runInView(() => b.getTask(taskId, 0));
    } catch {
      r = { stale: false, value: null };
    }
    if (r.stale || !still()) return;
    const p = r.value;
    if (!p || p.task_id !== taskId) {
      setPaneNote(OPEN_FAILED);
      return;
    }
    startPoll(p);
    // Straight from the card with the prompt key from _meta, never through the host (spec 2026-11-07).
    const pr = await gens.runInView(() => fetchPrompt(p.prompt_access));
    if (pr.stale || !still()) return;
    setPrompt(pr.value.kind === 'ok' ? { kind: 'ok', text: pr.value.prompt, truncated: pr.value.truncated } : { kind: 'none' });
  };

  /** Ask the host for full screen: true only when it applied it. Whatever width it grants is
   * kept: Codex's full screen is a side panel under 900 px, and handing it back inline closed
   * the panel the user had just opened. FullView stacks its panes when narrow. */
  const enterFull = async (): Promise<boolean> => {
    const b = bridgeRef.current;
    if (!b?.requestDisplayMode) return false;
    return (await within(b.requestDisplayMode('fullscreen'), DISPLAY_MODE_WAIT_MS, 'inline')) === 'fullscreen';
  };

  /** Open the full-screen list from the inline list, or from a finished card's strip over `days`.
   * A host that refuses full screen (or a narrow view) keeps today's in-card list instead. */
  const expand = async (from: 'list' | 'task', days?: number) => {
    const b = bridgeRef.current;
    if (!b) return;
    const chat = from === 'task' ? payload : null;
    if (from === 'task') {
      const r = await gens.run(() => b.listTasks({ days: days ?? 30 }));
      if (r.stale || r.value.kind === 'failed') return;
      const fresh = r.value.list;
      setList({ ...fresh, org: fresh.org ?? listRef.current?.org ?? null });
      listRef.current = fresh;
    }
    if (!(await enterFull())) {
      if (from === 'task') {
        // No full screen here: the list opens in the card, with a way back to the finished task.
        origin.current = chat;
        gens.bumpView();
        stopPoll();
        setListEpoch((e) => e + 1);
        setModeNow({ kind: 'list', back: true });
      }
      return;
    }
    origin.current = chat;
    setModeNow({ kind: 'full', from });
    const first = chat?.task_id ?? listRef.current?.items.find((i) => !i.deleted && !deleted.has(i.task_id))?.task_id ?? null;
    void selectInFull(first);
  };

  /** Leave the full view: back to the inline list, or to the chat's own task card. */
  const exitFull = (ask: boolean) => {
    const b = bridgeRef.current;
    const was = modeRef.current;
    if (was.kind !== 'full') return;
    if (ask) void b?.requestDisplayMode?.('inline');
    gens.bumpView();
    stopPoll();
    fullSelRef.current = null;
    setFullSel(null);
    const back = origin.current;
    origin.current = null;
    if (was.from === 'task' && back) {
      if (deleted.has(back.task_id)) {
        setModeNow({ kind: 'deleted', fromList: false });
        setPayload(back);
        return;
      }
      setModeNow({ kind: 'task', fromList: false });
      startPoll(back);
      return;
    }
    setModeNow({ kind: 'list' });
  };
  exitRef.current = exitFull;

  /** Back from the in-card list the strip opened (no full screen) to the chat's finished task. */
  const backToTask = () => {
    const card = origin.current;
    origin.current = null;
    gens.bumpView();
    if (!card) return;
    if (deleted.has(card.task_id)) {
      setPayload(card);
      setModeNow({ kind: 'deleted', fromList: false });
      return;
    }
    setModeNow({ kind: 'task', fromList: false });
    startPoll(card);
  };

  const strip: StripApi | undefined = canAnswer ? { open: (days) => void expand('task', days) } : undefined;

  // A finished card's task can be deleted elsewhere (the full list, another chat, the desktop): one
  // check when the card shows a finished task, and again whenever it comes back into view. Only
  // task_not_found changes anything; the poller is never restarted for it.
  const terminalTask = mode.kind === 'task' && payload && TERMINAL.has(payload.status) ? payload.task_id : null;
  useEffect(() => {
    const b = bridgeRef.current;
    if (!terminalTask || !canAnswer || !b?.checkTask) return;
    const id = terminalTask;
    const check = async () => {
      if (deleted.has(id)) return;
      const r = await b.checkTask!(id);
      if (r === 'deleted' && shownTask.current === id && modeRef.current.kind === 'task') markGone(id);
    };
    void check();
    const onVis = () => {
      if (document.visibilityState === 'visible') void check();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [terminalTask, canAnswer]);

  const back = () => {
    gens.bumpView();
    stopPoll();
    // A list the strip opened keeps its way back to the finished card.
    setMode({ kind: 'list', back: !!origin.current });
  };

  // Until the fonts are in, the skeleton holds the frame (a connect error shows at once).
  const showing = fontsIn || connectFailed;
  if (!showing) return <Skeleton kind={skeletonKind(tool)} theme={theme} />;

  // The task whose answers and downloads are current: the card's own, or the full view's pane task.
  shownTask.current = mode.kind === 'task' && payload ? payload.task_id
    : mode.kind === 'full' && payload && payload.task_id === fullSel ? fullSel : null;
  if (mode.kind === 'add' && add) return <AddFiles key={add.task_id} add={add} api={upload} theme={theme} embedded={embedded} />;
  if (mode.kind === 'list' && list) {
    return <TaskList key={listEpoch} list={list} theme={theme} embedded={embedded} actions={actions} onBack={mode.back ? backToTask : undefined} />;
  }
  if (mode.kind === 'full' && list) {
    const sel = fullSel && payload && payload.task_id === fullSel && !deleted.has(fullSel) ? payload : null;
    const live = !!sel && !TERMINAL.has(sel.status);
    const panePreview = preview.enabled
      ? { ...preview, mode: 'fullscreen', open: async () => true, close: async () => {} }
      : preview;
    const b = bridgeRef.current;
    return (
      <FullView list={list} theme={theme} actions={actions} selected={fullSel} from={mode.from}
        onSelect={(id) => void selectInFull(id)} paneNote={paneNote} live={live}
        onStop={b?.stopTask && fullSel ? async () => {
          const ok = await b.stopTask!(fullSel);
          if (ok) poller.current?.poke();
          return ok;
        } : undefined}
        onExit={() => exitFull(true)}
        pane={sel ? (
          <Card key={sel.task_id} payload={sel} theme={theme} embedded download={download} browser={browser}
            preview={panePreview} pane={{ prompt }} />
        ) : null} />
    );
  }
  if (mode.kind === 'deleted' && !mode.fromList && payload && deleted.has(payload.task_id)) {
    return <DeletedCard title={payload.title} org={payload.org} theme={theme} embedded={embedded} stats={payload.stats} strip={strip} />;
  }
  if (mode.kind === 'deleted') {
    return (
      <article class={cardClass(embedded)} data-theme={theme} aria-label="Frontier task">
        {mode.fromList && list ? (
          <div class="fc-backbar">
            <button type="button" class="fc-back" onClick={back}>All tasks</button>
          </div>
        ) : null}
        <p class="fc-note fc-deleted" role="status">{TASK_DELETED}</p>
      </article>
    );
  }
  if (payload && mode.kind === 'task') {
    return (
      <Card key={payload.task_id} payload={payload} theme={theme} embedded={embedded} answer={answer} download={download} browser={browser} upload={upload} preview={preview}
        onBack={mode.fromList && list ? back : undefined} strip={mode.fromList ? undefined : strip} />
    );
  }
  if (connectFailed) {
    return (
      <p class="fc-loading" role="alert">
        Couldn't connect to the chat app. Reload the conversation.
      </p>
    );
  }
  return <Skeleton kind={skeletonKind(tool)} theme={theme} />;
}
