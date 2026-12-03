import * as v from 'valibot';

/**
 * Schemas for the tool-result fields and the prompt-route body the card reads outside parsePayload /
 * parseList / parseAddFiles (those are hand-written and covered by hostile.test.tsx). A field the
 * card can live without is checked on its own (`loose`), so one bad field never hides a good one, as
 * the hand checks these replace behaved. A value that fails reads as absent, never as an error shown.
 */

/** An optional string: any other value reads as absent. */
const loose = v.fallback(v.optional(v.string()), undefined);

/** `structuredContent` of a failed tool call: `{ error: { code, message } }`. */
export const ToolError = v.looseObject({ error: v.looseObject({ code: loose, message: loose }) });

/** A refusable write's answer (frontier_answer, frontier_delete_task): `{ accepted, reason? }`. */
export const Acceptance = v.looseObject({ accepted: v.boolean(), reason: loose });

/** frontier_request_upload: the upload page. The URL is still put through safeHttps. */
export const Ticket = v.looseObject({ ticket_url: v.string() });

/** frontier_file_link: a download URL (still put through safeHttps) and a display name. */
export const FileLink = v.looseObject({ url: v.string(), name: loose });

/** GET <prompt route>: the task's first prompt. */
export const PromptBody = v.looseObject({
  prompt: v.string(),
  truncated: v.fallback(v.optional(v.boolean()), undefined),
});

/** A tool result's `_meta['frontier/prompt']`: the card's key to the task prompt (widget only, never
 *  shown to the model). The URL is still put through safeHttps and the /prompt path check. */
export const PromptAccess = v.looseObject({
  _meta: v.looseObject({
    'frontier/prompt': v.looseObject({ url: v.string(), token: v.pipe(v.string(), v.minLength(1), v.maxLength(4000)) }),
  }),
});

/** frontier_claim_notice (PFL-100): may the card post the message that wakes the model, and what. */
export const NoticeClaim = v.looseObject({
  post: v.boolean(),
  text: v.fallback(v.optional(v.pipe(v.string(), v.maxLength(1000))), undefined),
  retry_s: v.fallback(v.optional(v.number()), undefined),
});

/** One notes entry the server keeps for a client dossier (frontier_page_notes). */
export const NoteEntry = v.object({
  kind: v.pipe(v.string(), v.maxLength(32)),
  key: v.pipe(v.string(), v.maxLength(200)),
  value: v.union([v.pipe(v.string(), v.maxLength(4096)), v.boolean()]),
  updated_at: v.pipe(v.string(), v.maxLength(64)),
});

/** frontier_page_notes (living dossier phase 4): an HTTP-shaped answer the card hands the page. */
export const PageNotes = v.looseObject({
  code: v.pipe(v.number(), v.integer(), v.minValue(100), v.maxValue(599)),
  version: v.fallback(v.optional(v.number()), undefined),
  entries: v.fallback(v.optional(v.pipe(v.array(NoteEntry), v.maxLength(1000))), undefined),
  build_current: v.fallback(v.optional(v.boolean()), undefined),
  revision: loose,
  retry_after: loose,
  /** The Firm review flags page's explicit save, as written into the firm's settings. Only these
   * three fields, each checked, reach the page; anything else the server adds stays here. */
  firm: v.fallback(v.optional(v.object({
    saved: v.fallback(v.optional(v.pipe(v.array(v.string()), v.maxLength(400))), undefined),
    refused: v.fallback(v.optional(v.record(v.string(), v.string())), undefined),
    error: v.fallback(v.optional(v.string()), undefined),
  })), undefined),
});

/** `value` checked against `schema`, or null for any other shape. */
export function pick<S extends v.GenericSchema>(schema: S, value: unknown): v.InferOutput<S> | null {
  const r = v.safeParse(schema, value);
  return r.success ? r.output : null;
}
