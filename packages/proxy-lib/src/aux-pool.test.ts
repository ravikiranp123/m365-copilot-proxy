import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { auxConfig, auxBody, AuxPool, DEFAULT_AUX_OPENER, type AuxConfig } from "./aux-pool.js";
import type { Message } from "@m365-copilot/core";

const user = (content: string): Message => ({ role: "user", content });

const baseCfg: AuxConfig = {
  enabled: true,
  model: "claude-opus-4.8",
  threads: 2,
  window: 6,
  messageChars: 2000,
  maxChars: 16000,
  waitMs: 0,
  fullMaxChars: 0,
  opener: DEFAULT_AUX_OPENER,
};

afterEach(() => {
  for (const k of Object.keys(process.env)) if (k.startsWith("M365_AUX_")) delete process.env[k];
});

describe("auxConfig", () => {
  it("defaults", () => {
    expect(auxConfig({})).toEqual(baseCfg);
  });

  it("reads overrides", () => {
    const cfg = auxConfig({
      M365_AUX_MODEL: "claude-sonnet",
      M365_AUX_THREADS: "4",
      M365_AUX_WINDOW: "3",
      M365_AUX_MESSAGE_CHARS: "0",
      M365_AUX_MAX_CHARS: "5000",
      M365_AUX_WAIT_MS: "250",
      M365_AUX_FULL_MAX_CHARS: "120000",
      M365_AUX_OPENER: "answer only this",
    });
    expect(cfg).toMatchObject({ model: "claude-sonnet", threads: 4, window: 3, messageChars: 0, maxChars: 5000, waitMs: 250, fullMaxChars: 120000, opener: "answer only this" });
  });

  it("falls back on invalid / below-min values", () => {
    const cfg = auxConfig({
      M365_AUX_THREADS: "0", // below min 1
      M365_AUX_WINDOW: "x", // not a number
      M365_AUX_MESSAGE_CHARS: "-5", // below min 0
      M365_AUX_MAX_CHARS: "500", // below min 1000
      M365_AUX_WAIT_MS: "-1", // below min 0
    });
    expect(cfg).toMatchObject({ threads: 2, window: 6, messageChars: 2000, maxChars: 16000, waitMs: 0 });
  });

  it("M365_AUX_POOL=0 turns the pool off", () => {
    expect(auxConfig({ M365_AUX_POOL: "0" }).enabled).toBe(false);
    expect(auxConfig({ M365_AUX_POOL: "false" }).enabled).toBe(false);
    expect(auxConfig({}).enabled).toBe(true);
  });
});

describe("auxBody", () => {
  it("renders the last `window` messages into one user message with the opener, no tools", () => {
    const req = {
      model: "claude-opus-5.5",
      stream: true,
      stream_options: { include_usage: true },
      tools: [{ function: { name: "bash" } }],
      tool_choice: "auto",
      messages: [user("a"), user("b"), user("c"), user("d")],
    };
    const out = auxBody(req, { ...baseCfg, window: 2 });
    expect(out.model).toBe("claude-opus-4.8");
    expect(out.messages).toHaveLength(1);
    expect(out.messages[0].role).toBe("user");
    const text = out.messages[0].content as string;
    expect(text.startsWith(DEFAULT_AUX_OPENER)).toBe(true);
    expect(text).toContain("user: c");
    expect(text).toContain("user: d");
    expect(text).not.toContain("user: b");
    expect(out.tools).toBeUndefined();
    expect(out.tool_choice).toBeUndefined();
    // stream settings preserved
    expect(out.stream).toBe(true);
    expect(out.stream_options).toEqual({ include_usage: true });
  });

  it("caps each non-final window message to messageChars", () => {
    const long = "x".repeat(50);
    const out = auxBody({ model: "m", messages: [user(long), user("final")] }, { ...baseCfg, messageChars: 10 });
    const text = out.messages[0].content as string;
    // first message cut to 10 chars (+ ellipsis); final kept whole
    expect(text).toContain("…");
    expect(text).toContain("user: final");
    expect(text).not.toContain("x".repeat(20));
  });

  it("drops oldest window messages when over maxChars, keeping the final one", () => {
    const big = "y".repeat(400);
    // Two 406-char renders + the final would be ~827 chars; cap 600 forces one drop.
    const out = auxBody(
      { model: "m", messages: [user(big), user(big), user("final")] },
      { ...baseCfg, messageChars: 0, maxChars: 600 },
    );
    const text = out.messages[0].content as string;
    expect(text).toContain("user: final");
    expect((text.match(/y{400}/g) ?? []).length).toBe(1);
  });

  it("keeps the final message whole even if it alone exceeds maxChars", () => {
    const huge = "z".repeat(5000);
    const out = auxBody({ model: "m", messages: [user("earlier"), user(huge)] }, { ...baseCfg, messageChars: 0, maxChars: 1000 });
    const text = out.messages[0].content as string;
    expect(text).toContain("z".repeat(5000));
  });
});

describe("auxBody fullContext", () => {
  it("sends the whole conversation, no window and no per-message cap", () => {
    const long = "w".repeat(3000);
    const msgs = [
      { role: "system", content: "sys" } as Message,
      user("m1"),
      user(long),
      user("m8"),
      user("m9"),
      user("m10"),
      user("m11"),
      user("m12"),
    ];
    const out = auxBody({ model: "m", messages: msgs }, { ...baseCfg, window: 2, messageChars: 100 }, true);
    const text = out.messages[0].content as string;
    expect(text).toContain("system: sys");
    expect(text).toContain("user: m1"); // outside a window of 2, kept in full mode
    expect(text).toContain("w".repeat(3000)); // per-message cap not applied
  });

  it("honours M365_AUX_FULL_MAX_CHARS, keeping system + newest", () => {
    const big = "q".repeat(500);
    const msgs = [
      { role: "system", content: "SYSTEM_MARKER" } as Message,
      user(big + "OLDEST_MARKER"),
      user(big + "NEWER_MARKER"),
      user("final"),
    ];
    const out = auxBody({ model: "m", messages: msgs }, { ...baseCfg, fullMaxChars: 700 }, true);
    const text = out.messages[0].content as string;
    // The system message and the final message are always kept.
    expect(text).toContain("system: SYSTEM_MARKER");
    expect(text).toContain("user: final");
    // The oldest non-system message was dropped to fit the cap; a newer one stays.
    expect(text).not.toContain("OLDEST_MARKER");
    expect(text).toContain("NEWER_MARKER");
  });

  it("fullMaxChars=0 means no aux cap (whole conversation kept)", () => {
    const big = "r".repeat(5000);
    const out = auxBody({ model: "m", messages: [user(big), user("final")] }, { ...baseCfg, fullMaxChars: 0 }, true);
    const text = out.messages[0].content as string;
    expect(text).toContain("r".repeat(5000));
    expect(text).toContain("user: final");
  });
});

describe("AuxPool", () => {
  afterEach(() => {
    // each test builds its own pool; nothing global to reset
  });

  it("reuses aux:0 across sequential acquire/release", async () => {
    const pool = new AuxPool();
    const cfg = { ...baseCfg, threads: 2 };
    const a = await pool.acquire(cfg);
    expect(a?.key).toBe("aux:0");
    const conv = a!.conv;
    pool.release(a!);
    const b = await pool.acquire(cfg);
    expect(b?.key).toBe("aux:0");
    expect(b!.conv).toBe(conv); // same slot, same conversation reused
    pool.release(b!);
    expect(pool.size).toBe(1);
  });

  it("threads=1 & waitMs=0 ⇒ second concurrent acquire is null", async () => {
    const pool = new AuxPool();
    const cfg = { ...baseCfg, threads: 1, waitMs: 0 };
    const a = await pool.acquire(cfg);
    expect(a?.key).toBe("aux:0");
    const b = await pool.acquire(cfg);
    expect(b).toBeNull();
    pool.release(a!);
  });

  it("waitMs>0 gets the slot after a release", async () => {
    const pool = new AuxPool();
    const cfg = { ...baseCfg, threads: 1, waitMs: 1000 };
    const a = await pool.acquire(cfg);
    const pending = pool.acquire(cfg); // blocks on the waiter list
    pool.release(a!); // hands the slot straight to the waiter
    const b = await pending;
    expect(b?.key).toBe("aux:0");
    pool.release(b!);
  });

  it("waitMs>0 times out to null when no release comes", async () => {
    const pool = new AuxPool();
    const cfg = { ...baseCfg, threads: 1, waitMs: 20 };
    const a = await pool.acquire(cfg);
    const b = await pool.acquire(cfg);
    expect(b).toBeNull();
    pool.release(a!);
  });

  it("raising threads adds a slot", async () => {
    const pool = new AuxPool();
    const a = await pool.acquire({ ...baseCfg, threads: 1 });
    expect(await pool.acquire({ ...baseCfg, threads: 1 })).toBeNull();
    const b = await pool.acquire({ ...baseCfg, threads: 2 });
    expect(b?.key).toBe("aux:1");
    pool.release(a!);
    pool.release(b!);
    expect(pool.size).toBe(2);
  });

  it("acquire resets the slot's sentMessageCount so the full aux message is sent", async () => {
    const pool = new AuxPool();
    const cfg = { ...baseCfg, threads: 1 };
    const a = await pool.acquire(cfg);
    a!.conv.sentMessageCount = 5;
    pool.release(a!);
    const b = await pool.acquire(cfg);
    expect(b!.conv.sentMessageCount).toBe(0);
    pool.release(b!);
  });

  describe("on Node 20, which has no Promise.withResolvers", () => {
    const original = Object.getOwnPropertyDescriptor(Promise, "withResolvers");
    beforeEach(() => {
      Reflect.deleteProperty(Promise, "withResolvers");
    });
    afterEach(() => {
      if (original) Object.defineProperty(Promise, "withResolvers", original);
    });

    it("a waiter gets the slot after a release", async () => {
      const pool = new AuxPool();
      const cfg = { ...baseCfg, threads: 1, waitMs: 1000 };
      const a = await pool.acquire(cfg);
      const pending = pool.acquire(cfg);
      pool.release(a!);
      const b = await pending;
      expect(b?.key).toBe("aux:0");
      pool.release(b!);
    });

    it("a waiter times out to null", async () => {
      const pool = new AuxPool();
      const cfg = { ...baseCfg, threads: 1, waitMs: 20 };
      const a = await pool.acquire(cfg);
      expect(await pool.acquire(cfg)).toBeNull();
      pool.release(a!);
    });
  });
});
