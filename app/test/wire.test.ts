import { describe, expect, it } from 'vitest';
import { Acceptance, FileLink, PromptAccess, PromptBody, Ticket, ToolError, pick } from '../src/wire';

describe('wire schemas (tool results and the prompt route)', () => {
  it('pick returns the checked value, or null for any other shape', () => {
    expect(pick(Ticket, { ticket_url: 'https://x/t', extra: 1 })).toEqual({ ticket_url: 'https://x/t', extra: 1 });
    for (const v of [null, undefined, 'x', 1, [], { ticket_url: 3 }]) expect(pick(Ticket, v)).toBeNull();
  });

  it('a tool error keeps each field on its own: a bad code never hides a good message', () => {
    expect(pick(ToolError, { error: { code: 7, message: 'Task is gone' } })?.error).toEqual({ code: undefined, message: 'Task is gone' });
    expect(pick(ToolError, { error: { code: 'task_not_found', message: { html: '<b>' } } })?.error).toEqual({
      code: 'task_not_found',
      message: undefined,
    });
    expect(pick(ToolError, { error: 'nope' })).toBeNull();
  });

  it('an acceptance needs a boolean `accepted`; a non-string reason reads as absent', () => {
    expect(pick(Acceptance, { accepted: false, reason: 'busy' })).toEqual({ accepted: false, reason: 'busy' });
    expect(pick(Acceptance, { accepted: true, reason: 42 })).toEqual({ accepted: true, reason: undefined });
    expect(pick(Acceptance, { accepted: 'yes' })).toBeNull();
  });

  it('a file link needs a string url; a non-string name reads as absent', () => {
    expect(pick(FileLink, { url: 'https://x/f', name: 3 })).toEqual({ url: 'https://x/f', name: undefined });
    expect(pick(FileLink, { name: 'f' })).toBeNull();
  });

  it('a prompt body needs a string prompt; truncated is true only when it is the boolean true', () => {
    expect(pick(PromptBody, { prompt: 'p', truncated: true })).toEqual({ prompt: 'p', truncated: true });
    expect(pick(PromptBody, { prompt: 'p', truncated: 'yes' })).toEqual({ prompt: 'p', truncated: undefined });
    expect(pick(PromptBody, { prompt: 1 })).toBeNull();
  });

  it('prompt access needs a url and a 1-4000 character token under _meta', () => {
    const meta = (token: unknown) => ({ _meta: { 'frontier/prompt': { url: 'https://x/v1/runs/t/prompt', token } } });
    expect(pick(PromptAccess, meta('k'))?._meta['frontier/prompt'].token).toBe('k');
    for (const t of ['', 'k'.repeat(4001), 7, undefined]) expect(pick(PromptAccess, meta(t))).toBeNull();
    expect(pick(PromptAccess, { _meta: null })).toBeNull();
  });

  it('prototype keys in a payload never reach the parsed object or Object.prototype', () => {
    // JSON.parse makes "__proto__" an own data key; a parser that copied it with plain assignment would set
    // the result's prototype to the attacker's object. valibot drops __proto__, prototype and constructor.
    const v = JSON.parse('{"accepted": true, "__proto__": {"polluted": true}, "constructor": {"prototype": {"polluted": true}}}');
    expect(Object.hasOwn(v, '__proto__')).toBe(true);
    const out = pick(Acceptance, v);
    expect(out?.accepted).toBe(true);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.hasOwn(out!, '__proto__')).toBe(false);
    expect(Object.hasOwn(out!, 'constructor')).toBe(false);
    expect((out as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
