import type { ListPayload, ListStatus, Source } from './list';
import type { NoticeClaim, NoticeKind, NoticeReport } from './notice';
import type { TaskPayload } from './types';
import type { AddFilesPayload } from './upload/addFiles';
import type { TicketResult } from './upload/transfer';

/** The answer value frontier_answer takes: a question's Answer list or a form submission. */
export type Answers = Record<string, unknown>[] | { values: Record<string, unknown> } | { deferred: true };

/** What came of a card answer. `payload` is the fresh task state the tool returns, when it parsed. */
export type AnswerOutcome =
  | { kind: 'accepted'; payload: TaskPayload | null }
  | { kind: 'refused'; reason: string; payload: TaskPayload | null }
  | { kind: 'failed'; message: string };

/** A result dropped because the card moved on (another view, task or query) before it arrived. */
export type Stale = { kind: 'stale' };

export interface ListQuery { days: number; status?: ListStatus | null; source?: Source | null; cursor?: string | null; query?: string | null }
export type ListOutcome = { kind: 'ok'; list: ListPayload } | { kind: 'failed'; message: string };
/** A browser link for one delivered file or the zipped folder (frontier_file_link). */
export type LinkOutcome = { kind: 'ok'; url: string; name: string } | { kind: 'failed'; message: string; gone?: true };
/** GET /v1/runs/{id}/prompt over the view token: the user's own words; `gone` when the task no longer exists. */
export type PromptOutcome = { kind: 'ok'; prompt: string; truncated: boolean } | { kind: 'gone' } | { kind: 'failed' };
/** What came of a download click: the host opened the link, or the card shows it as a plain link. */
export type DownloadOutcome = { kind: 'opened' } | { kind: 'link'; url: string; name: string } | { kind: 'failed'; message: string };
export type DeleteOutcome = { kind: 'deleted' } | { kind: 'refused'; reason: string } | { kind: 'failed'; message: string };

/** A change the dossier page saves (its notes engine's op): a set with a value, or an unset. */
export interface NoteOp { op: 'set' | 'unset'; kind: string; key: string; value?: string | boolean }
/** What the page asks the card to read or save (living dossier phase 4). `bid`: its build id. */
export interface NotesRequest { method: 'GET' | 'PATCH'; bid: string; batch?: string; ops?: NoteOp[] }
/** The server's answer, shaped as the page's own fetch would see it; `revision` names the page
 *  file's archived copy (a new one means a newer pass). status 0: no answer. */
export interface NotesReply {
  status: number;
  json: { version: number; entries: unknown[]; build_current: boolean; firm?: { saved?: string[]; refused?: Record<string, string>; error?: string } } | null;
  after: string | null;
  revision: string | null;
}

/** What the card tells the server about the host (no user data): see Bridge.hostInfo. */
export interface HostInfo {
  host?: { name?: string; version?: string };
  platform?: 'web' | 'desktop' | 'mobile';
  displayModes?: string[];
  displayMode?: string;
  container?: { width?: number; height?: number; maxWidth?: number; maxHeight?: number };
}

/** The card's heartbeat (PFL-100): can it post into the chat, and on which host. */
/** The card's heartbeat on its reads (PFL-100). `turn`: the task turn this card would notify for,
 *  sent only with post=true (a card notifies for its own turn only). */
export interface CardInfo { post: boolean; host?: string; turn?: number }

export interface Bridge {
  /** Every tool result the host shows this card for (start_task, get_task, wait_task). */
  onPayload(cb: (p: TaskPayload) => void): void;
  /** frontier_get_task through the host (runs under the user's OAuth grant). `card` is the card's
   * heartbeat (PFL-100), sent on the card's own reads only. */
  getTask(taskId: string, after: number, card?: CardInfo): Promise<TaskPayload | null>;
  theme(): 'light' | 'dark';
  /** The tool the host called to show this card, when the host says (picks the loading skeleton). */
  toolName?(): string | undefined;
  /** The host changed its theme (light/dark toggle) while the card is open. */
  onThemeChange(cb: (t: 'light' | 'dark') => void): void;
  /** True while the host shows the card inside its own frame (every display mode but fullscreen,
   * and whenever the host does not say): the card then draws no outer border, radius or shadow,
   * so the frame is not doubled. Optional: a bridge without it counts as embedded. */
  embedded?(): boolean;
  /** The host changed its display mode (inline, pip, fullscreen) while the card is open. */
  onEmbeddedChange?(cb: (embedded: boolean) => void): void;
  /** The host handshake failed (not inside a host, or it refused). Fires at most once, even if registered late. */
  onConnectError(cb: (e: unknown) => void): void;
  /** True once the host said it forwards the card's own tool calls (answers from the card). */
  canCallTools(): boolean;
  /** The handshake finished (capabilities known). Fires at most once, even if registered late. */
  onReady(cb: () => void): void;
  /** frontier_answer through the host. Never retried: a timeout or error is reported as failed. */
  answer(taskId: string, askId: string, answers: Answers): Promise<AnswerOutcome>;
  /** frontier_list_tasks tool results the host shows this card for ("Parallel Frontier Tasks"). */
  onList(cb: (l: ListPayload) => void): void;
  /** frontier_list_tasks from the card: a filter change or "Show more". */
  listTasks(q: ListQuery): Promise<ListOutcome>;
  /** frontier_delete_task (app-only): only ever called from the user's click on Delete. Never retried. */
  deleteTask(taskId: string): Promise<DeleteOutcome>;
  /** frontier_file_link (app-only): a presigned link for one delivered file (`path`, as the card
   * shows it) or the zipped folder (`path` null). Only ever called from the user's click. */
  fileLink(taskId: string, path: string | null): Promise<LinkOutcome>;
  /** frontier_page_notes (app-only, living dossier phase 4): read or save the notes of the client
   * dossier the card previews at `path`, for the page, which has no network of its own. */
  pageNotes?(taskId: string, path: string, req: NotesRequest): Promise<NotesReply>;
  /** Ask the host to open `url` in the user's browser (MCP Apps `ui/open-link`). False when the
   * host has no link support or declined: the card then shows the link itself. */
  openLink(url: string): Promise<boolean>;
  /** Ask the host to save bytes the card holds (MCP Apps `ui/download-file`; the host confirms). False
   * when the host does not offer it, declined, or failed. Only ever called from a user's click. */
  downloadFile?(name: string, mime: string, base64: string): Promise<boolean>;
  /** Display modes the host offers (MCP Apps `availableDisplayModes`); undefined when it does not say. */
  displayModes?(): string[] | undefined;
  /** The display mode the card is shown in now: 'inline' when the host does not say. */
  displayMode?(): string;
  /** Ask the host for a display mode. Resolves with the mode the host actually applied (which may
   * be the current one when it refuses or fails); never rejects and never assumes the request was granted. */
  requestDisplayMode?(mode: 'inline' | 'fullscreen' | 'pip'): Promise<string>;
  /** The display mode, or the modes on offer, changed. Called with the current mode. */
  onDisplayModeChange?(cb: (mode: string) => void): void;
  /** Host safe-area insets in pixels (MCP Apps `safeAreaInsets`); undefined when the host does not say. */
  safeArea?(): { top: number; right: number; bottom: number; left: number } | undefined;
  /** Host name/version, platform, display modes and container size from the host context. No user data. */
  hostInfo?(): HostInfo;
  /** frontier_stop_task from the card: only ever called from the user's click on Stop task.
   * True when the server accepted it. Never retried. */
  stopTask?(taskId: string): Promise<boolean>;
  /** frontier_add_files tool results: the card's "Add files" view for a task (new or existing). */
  onAddFiles?(cb: (a: AddFilesPayload) => void): void;
  /** frontier_request_upload (no `files`) from the card: one upload ticket for `taskId`. */
  uploadTicket?(taskId: string, instruction?: string): Promise<TicketResult>;
  /** Post `text` into the chat as the user (MCP Apps `ui/message`). False when the host cannot. */
  sendMessage?(text: string): Promise<boolean>;
  /** Whether the host lets the card post into the chat, and its name (PFL-100): the heartbeat on
   * the card's reads, so the model learns the card will wake it when the task finishes. */
  cardInfo?(): CardInfo;
  /** frontier_claim_notice (app-only): may this card post the one message that wakes the model for
   * this turn and kind? Null on any failure (the card then posts nothing). */
  claimNotice?(taskId: string, turn: number, kind: NoticeKind, cardId: string, report?: NoticeReport): Promise<NoticeClaim | null>;
  /** One frontier_get_task to learn whether a finished card's task still exists: 'deleted' only for
   * task_not_found, 'unknown' for any other failure (the card then changes nothing). */
  checkTask?(taskId: string): Promise<'ok' | 'deleted' | 'unknown'>;
}
