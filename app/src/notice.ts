import type { TaskPayload } from './types';

/**
 * The card's one message that wakes the model (PFL-100). A chat model acts only inside a turn: once
 * it ends its turn, nothing brings it back when the task finishes. The card can, by posting a
 * message into the chat as the user. The server decides whether this card may post (one message
 * per turn and kind, never while the model is still waiting on the task, never for a turn the model
 * already saw finished) and returns the text; the card only asks and posts.
 */
export type NoticeKind = 'done' | 'error' | 'files';
export type NoticeReport = 'posted' | 'not_posted';

/** This card's own random id for its claims: the server grants the same card again when its first
 *  answer was lost on the way back, and refuses other cards while the claim is fresh. */
export function newCardId(): string {
  const bytes = new Uint8Array(12);
  try {
    crypto.getRandomValues(bytes);
  } catch {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return 'card-' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
export interface NoticeClaim { post: boolean; text?: string; retry_s?: number }

/** What this payload would wake the model for, if anything. A Stop the user pressed, a question, a
 *  form or a browser takeover are not: the card already puts those in front of the user. */
export function noticeKind(p: TaskPayload): NoticeKind | null {
  if (p.status === 'done' && !p.saved) return 'done';
  if (p.status === 'error') return 'error';
  if (p.open_ask?.kind === 'files') return 'files';
  return null;
}

const MAX_RETRIES = 8;
/** A claim that failed outright (a network or host error, not a refusal) is asked again after
 *  5, 10, 20, then 40 s. */
const failureDelayS = (n: number) => Math.min(40, 5 * 2 ** n);

export class Notifier {
  /** Keys asked, or waiting for their retry: a poll in between does not ask again early. */
  private asked = new Set<string>();
  private retries = 0;
  private timers = new Map<string, unknown>();
  /** The newest payload per key, so a retry claims against what the card shows now. */
  private latest = new Map<string, TaskPayload>();
  private postFailed = false;

  constructor(private o: {
    /** Null on any failure (the call itself failed); a refusal is {post: false}. */
    claim: (taskId: string, turn: number, kind: NoticeKind) => Promise<NoticeClaim | null>;
    post: (text: string) => Promise<boolean>;
    /** How the post of a granted claim went: posted (final on the server) or not_posted (the claim
     *  is freed, and the server stops counting on this card). */
    report?: (taskId: string, turn: number, kind: NoticeKind, how: NoticeReport) => Promise<unknown>;
    setTimer?: (fn: () => void, ms: number) => unknown;
    clearTimer?: (h: unknown) => void;
  }) {}

  /** True once a post failed: the host refused the card's message, so the card stops telling the
   *  server it can wake the model (its heartbeat then says post=false). */
  get broken(): boolean {
    return this.postFailed;
  }

  /** A payload for the card's own task and turn (the caller checks that): claim once per
   *  (task, turn, kind), post when granted, and ask again later while the model is waiting, while
   *  another card holds the claim (it may release it), or when the claim call itself failed. The
   *  key stays asked until its retry is due, so the card's 1-5 s polls never shorten the delay. */
  async see(p: TaskPayload): Promise<void> {
    if (this.postFailed) return;
    const kind = noticeKind(p);
    if (!kind) return;
    const turn = p.turn ?? 1;
    const key = `${p.task_id}:${turn}:${kind}`;
    this.latest.set(key, p);
    if (this.asked.has(key)) return;
    this.asked.add(key);
    let claim: NoticeClaim | null = null;
    try {
      claim = await this.o.claim(p.task_id, turn, kind);
    } catch {
      claim = null;
    }
    if (claim?.post && claim.text) {
      const ok = await this.o.post(claim.text).catch(() => false);
      if (!ok) this.postFailed = true;
      await this.o.report?.(p.task_id, turn, kind, ok ? 'posted' : 'not_posted')?.catch(() => undefined);
      return;
    }
    const delayS = claim === null ? failureDelayS(this.retries) : claim.retry_s;
    if (delayS && this.retries < MAX_RETRIES) {
      this.retries += 1;
      const set = this.o.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
      this.timers.set(key, set(() => {
        this.timers.delete(key);
        this.asked.delete(key);
        void this.see(this.latest.get(key) ?? p);
      }, Math.min(60, Math.max(5, delayS)) * 1000));
    }
  }

  stop(): void {
    const clear = this.o.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    for (const h of this.timers.values()) clear(h);
    this.timers.clear();
  }
}
