// A small, shared pool of M365 threads for auxiliary harness requests.
//
// An auxiliary request (recognised by aux-rules.ts) is not part of the real
// conversation — an omp composer prediction or cache warm, another harness's
// title or suggestion call. Serving it on the session's own (possibly metered)
// model opens a fresh thread per session carrying the whole history. Instead the
// handler routes a matched request here: a global pool of a few threads, each
// seeing only a short window of the conversation, on a cheap model, with no
// tools.
//
// Every aux message carries the opener (M365_AUX_OPENER) telling the model to
// answer only the current message, so the threads need no per-thread opened
// state and any thread can serve any session.

import { ModelSession, envFlag, getMessageContent, type EnvLike, type Message } from "@m365-copilot/core";
import { freshConversationState, type ConversationState } from "./handler.js";

/** The built-in opener prefixed to every aux message. */
export const DEFAULT_AUX_OPENER =
  "Each message in this conversation is an independent request. Answer only the current message, in the format it asks for; earlier messages are not context.";

/** Live aux configuration, read fresh per request (like replay.ts turnChunkBytes). */
export interface AuxConfig {
  /** Whether the pool is on; off ⇒ aux requests stay on the normal path, still
   *  tool-less and keyed apart from the main conversation. */
  enabled: boolean;
  /** The cheap model aux threads run on. */
  model: string;
  /** How many shared threads at most. */
  threads: number;
  /** How many trailing messages of the conversation each aux turn sees. */
  window: number;
  /** Per-window-message character cap (the final message excepted); 0 = no cap. */
  messageChars: number;
  /** Total character cap on the rendered window; oldest messages drop first, the
   *  final message is always kept whole. */
  maxChars: number;
  /** How long to wait for a free thread when all are busy; 0 ⇒ empty reply at once. */
  waitMs: number;
  /** Total character cap on a fullContext request's whole-conversation render;
   *  0 = no aux-specific cap (the handler's replay chunking still applies). When
   *  over it, the system messages and the newest messages that fit are kept. */
  fullMaxChars: number;
  /** Prefixed to every aux message. */
  opener: string;
}

/** An integer env var, clamped to a minimum; invalid or below-min ⇒ default. */
function intEnv(name: string, def: number, min: number, env: EnvLike): number {
  const raw = env[name]?.trim();
  const v = Number(raw);
  if (!raw || !Number.isInteger(v) || v < min) return def;
  return v;
}

/** The current aux config, read live from the environment. */
export function auxConfig(env: EnvLike = process.env): AuxConfig {
  return {
    enabled: envFlag("M365_AUX_POOL", true, env),
    model: env.M365_AUX_MODEL?.trim() || "claude-opus-4.8",
    threads: intEnv("M365_AUX_THREADS", 2, 1, env),
    window: intEnv("M365_AUX_WINDOW", 6, 1, env),
    messageChars: intEnv("M365_AUX_MESSAGE_CHARS", 2000, 0, env),
    maxChars: intEnv("M365_AUX_MAX_CHARS", 16000, 1000, env),
    waitMs: intEnv("M365_AUX_WAIT_MS", 0, 0, env),
    fullMaxChars: intEnv("M365_AUX_FULL_MAX_CHARS", 0, 0, env),
    opener: env.M365_AUX_OPENER ?? DEFAULT_AUX_OPENER,
  };
}

/** A request shape the aux body builder reads. */
export interface AuxRequest {
  model: string;
  messages: Message[];
  stream?: boolean;
  stream_options?: unknown;
  [k: string]: unknown;
}

/** One message of the window, rendered `role: text`, tool calls/results briefly. */
function renderMessage(m: Message): string {
  let text = getMessageContent(m).trim();
  if (m.role === "assistant" && m.tool_calls?.length) {
    const calls = m.tool_calls
      .map((c) => {
        const args = c.function.arguments ?? "";
        const brief = args.length > 200 ? `${args.slice(0, 200)}…` : args;
        return `${c.function.name}(${brief})`;
      })
      .join(", ");
    text = text ? `${text}\n[tool calls: ${calls}]` : `[tool calls: ${calls}]`;
  }
  if (m.role === "tool") {
    text = text ? `[tool result] ${text}` : "[tool result]";
  }
  return `${m.role}: ${text}`;
}

const SEP = "\n\n";

/**
 * Build the body sent to an aux thread: the conversation rendered as a single
 * `user` message, prefixed with the opener, with tools removed and the model
 * swapped for the cheap aux model. `stream` / `stream_options` are kept so the
 * client's streaming choice is honoured.
 *
 * Window mode (fullContext false): the last `window` messages; every one except
 * the final cut to `messageChars` (0 = no cap); then, if the whole thing is over
 * `maxChars`, the oldest are dropped until it fits, the final kept whole.
 *
 * Full-context mode (fullContext true): the WHOLE conversation, no window and no
 * per-message cap. Bounded by `fullMaxChars` (0 = no aux cap, leaving it to the
 * handler's replay chunking): over it, the system messages and the newest
 * messages that fit are kept, the final message always whole.
 */
export function auxBody(req: AuxRequest, cfg: AuxConfig, fullContext = false): AuxRequest {
  const picked = fullContext ? req.messages : req.messages.slice(-cfg.window);
  const perMsgCap = fullContext ? 0 : cfg.messageChars;
  const totalCap = fullContext ? cfg.fullMaxChars : cfg.maxChars;
  const lastIndex = picked.length - 1;

  const parts = picked.map((m, i) => {
    const full = renderMessage(m);
    const capped = i !== lastIndex && perMsgCap > 0 && full.length > perMsgCap ? `${full.slice(0, perMsgCap)}…` : full;
    return { text: capped, system: m.role === "system", final: i === lastIndex };
  });

  // Over the total cap: drop the oldest droppable part until it fits. The final
  // message is always kept; in full-context mode the system messages are too.
  if (totalCap > 0) {
    const fits = () => parts.reduce((n, p) => n + p.text.length, 0) + SEP.length * Math.max(0, parts.length - 1) <= totalCap;
    while (!fits()) {
      const i = parts.findIndex((p) => !p.final && !(fullContext && p.system));
      if (i < 0) break; // only the final (and, in full mode, system) are left
      parts.splice(i, 1);
    }
  }

  const content = `${cfg.opener}${SEP}${parts.map((p) => p.text).join(SEP)}`;
  const { tools, tool_choice, messages, model, ...rest } = req;
  void tools;
  void tool_choice;
  void messages;
  void model;
  return { ...rest, model: cfg.model, messages: [{ role: "user", content }] };
}

/** One pooled thread. */
export interface AuxSlot {
  /** The conversation key the handler pins it under (`aux:0`, `aux:1`, …). */
  key: string;
  index: number;
  conv: ConversationState;
  busy: boolean;
}

/**
 * The global aux thread pool (one per process, shared by every session and
 * profile). Slots are created lazily up to the live `threads`; lowering it never
 * closes an open slot.
 */
export class AuxPool {
  private slots: AuxSlot[] = [];
  /** Callers blocked on a free slot (M365_AUX_WAIT_MS > 0), FIFO. */
  private waiters: Array<(slot: AuxSlot) => void> = [];

  private createSlot(index: number): AuxSlot {
    // A fresh Chat conversation, built exactly like SessionPool.resolve builds
    // one (freshConversationState). Aux requests never carry tools, so the
    // native path is never taken and default session options suffice.
    const conv = freshConversationState(new ModelSession(), false);
    return { key: `aux:${index}`, index, conv, busy: false };
  }

  /** Mark a slot busy and reset its sent-message count, so the handler sends the
   *  full aux message into the SAME M365 conversation rather than a
   *  "Please continue." delta. */
  private markBusy(slot: AuxSlot): void {
    slot.busy = true;
    slot.conv.sentMessageCount = 0;
  }

  /** Take a free thread, create one up to `threads`, else wait up to `waitMs`
   *  (0 ⇒ null immediately). */
  async acquire(cfg: AuxConfig): Promise<AuxSlot | null> {
    const free = this.slots.find((s) => !s.busy && s.index < cfg.threads);
    if (free) {
      this.markBusy(free);
      return free;
    }
    if (this.slots.length < cfg.threads) {
      const slot = this.createSlot(this.slots.length);
      this.slots.push(slot);
      this.markBusy(slot);
      return slot;
    }
    if (cfg.waitMs <= 0) return null;
    return this.waitForSlot(cfg.waitMs);
  }

  /** Free a thread; hand it straight to the next waiter if any. */
  release(slot: AuxSlot): void {
    slot.busy = false;
    const waiter = this.waiters.shift();
    if (waiter) {
      this.markBusy(slot);
      waiter(slot);
    }
  }

  private waitForSlot(waitMs: number): Promise<AuxSlot | null> {
    const { promise, resolve } = Promise.withResolvers<AuxSlot | null>();
    const onSlot = (slot: AuxSlot): void => {
      clearTimeout(timer);
      resolve(slot);
    };
    const timer = setTimeout(() => {
      const i = this.waiters.indexOf(onSlot);
      if (i >= 0) this.waiters.splice(i, 1);
      resolve(null);
    }, waitMs);
    timer.unref?.();
    this.waiters.push(onSlot);
    return promise;
  }

  /** For tests: drop every slot and waiter. */
  reset(): void {
    for (const s of this.slots) s.conv.session.close?.();
    this.slots = [];
    this.waiters = [];
  }

  /** Open slots and whether each is serving a request, for the dashboard. */
  snapshot(): Array<{ key: string; busy: boolean }> {
    return this.slots.map((s) => ({ key: s.key, busy: s.busy }));
  }

  /** Open slots, for tests. */
  get size(): number {
    return this.slots.length;
  }
}

/** The process-global aux pool the handler routes matched requests to. */
export const auxPool = new AuxPool();

/** The refusal ladder's reword call (refusal.ts): the aux settings on its own
 *  thread and model, M365_AUX_REWORD_MODEL (`gpt-6.2` by default: unmetered,
 *  ~7 s, another model family than the Claude tones it rewords for). One thread,
 *  opened on first use; a second refusal waits for it. */
export function rewordAuxConfig(env: EnvLike = process.env): AuxConfig {
  return { ...auxConfig(env), enabled: true, model: env.M365_AUX_REWORD_MODEL?.trim() || "gpt-6.2", threads: 1, waitMs: 120_000 };
}

/** The reword call's thread (rewordAuxConfig). */
export const rewordPool = new AuxPool();

/** Claude Code's auto-mode verdict calls (safeguards.ts): one thread of their own. */
export const safeguardsPool = new AuxPool();
