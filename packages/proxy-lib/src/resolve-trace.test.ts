import { describe, expect, it } from "vitest";
import {
  describeRejection,
  freshReason,
  messageSignature,
  nativeToolOutcome,
  tailSignature,
  type PooledConversation,
  type TraceMessage,
} from "./resolve-trace.js";
import { SessionPool } from "./handler.js";
import { ChatCompletionRequest } from "./schemas.js";

const sys: TraceMessage = { role: "system", content: "s" };
const u = (content: string): TraceMessage => ({ role: "user", content });
const a = (content: string): TraceMessage => ({ role: "assistant", content });

describe("message signatures", () => {
  it("tell apart two messages of the same role and match the same message", () => {
    expect(messageSignature(u("one"))).toBe(messageSignature(u("one")));
    expect(messageSignature(u("one"))).not.toBe(messageSignature(u("two")));
    expect(messageSignature(u("one"))).toMatch(/^u:[0-9a-f]{6}$/);
  });
});

describe("freshReason", () => {
  it("is first-message with nothing pooled and no earlier reply", () => {
    expect(freshReason([sys, u("go")], [])).toBe("first-message");
  });
  it("is history-without-pool when the request carries replies the pool never saw (restart)", () => {
    expect(freshReason([sys, u("go"), a("done"), u("next")], [])).toBe("history-without-pool");
  });
  it("is resolve-miss when pooled conversations were passed over", () => {
    const pooled: PooledConversation = { cid: "c", activeRequests: 0, sentMessageCount: 2, lastReply: "x" };
    expect(freshReason([sys, u("go")], [pooled])).toBe("resolve-miss");
  });
});

describe("describeRejection", () => {
  it("shows a dropped assistant reply: same count, history changed, reply missing", () => {
    // The stored conversation sent [sys, u1, a1, u2] and answered "a2". The client
    // re-sends a history that lost a1 and carries a new user message instead.
    const sent = [sys, u("u1"), a("a1"), u("u2")];
    const conv: PooledConversation = { cid: "c1", activeRequests: 0, sentMessageCount: 4, lastReply: "a2", sentTail: tailSignature(sent) };
    const line = describeRejection(conv, [sys, u("u1"), u("u2"), u("u3")], null);
    expect(line).toContain("reason=not-longer");
    expect(line).toContain("sentHistory=changed");
    expect(line).toContain("lastReply=mismatch");
    expect(line).toContain("requestRolesTail=suuu");
  });
  it("names a busy conversation", () => {
    const conv: PooledConversation = { cid: "c2", activeRequests: 1, sentMessageCount: 1, lastReply: null };
    expect(describeRejection(conv, [u("a"), a("b"), u("c")], "b")).toContain("reason=busy");
  });
});

describe("nativeToolOutcome", () => {
  it("flags M365's own missing-tool reply even when nothing reached /mcp", () => {
    expect(nativeToolOutcome({ calls: 0, frames: 0, text: "NO CONTENT AVAILABLE" })).toBe("tools-missing-reply");
  });
  it("flags tool frames that never became a tools/call", () => {
    expect(nativeToolOutcome({ calls: 1, frames: 3, text: "done" })).toBe("calls-never-reached-mcp");
  });
  it("is tools-used when every frame reached /mcp, and no-tool-activity for a plain answer", () => {
    expect(nativeToolOutcome({ calls: 2, frames: 2, text: "done" })).toBe("tools-used");
    expect(nativeToolOutcome({ calls: 0, frames: 0, text: "hello" })).toBe("no-tool-activity");
  });
});

describe("SessionPool.resolve: fresh-conversation reasons", () => {
  const token = `x.${Buffer.from(JSON.stringify({ oid: "synthetic", tid: "synthetic", aud: "test", iss: "test", exp: 9999999999 })).toString("base64url")}.x`;
  const parse = (messages: TraceMessage[]) => ChatCompletionRequest.parse({ model: "m365-copilot", messages }).messages;
  const history = [sys, u("first"), a("answer one"), u("second")];

  /** Resolve `messages` and record the turn as answered, as the handler does. */
  function ranTurn(pool: SessionPool, messages: TraceMessage[], reply: string) {
    const conv = pool.resolve(parse(messages));
    conv.sentMessageCount = messages.length;
    conv.lastReply = reply;
    return conv;
  }

  it("opens a fresh conversation for the same request sent again without its reply (resolve-miss)", () => {
    const pool = new SessionPool({ getToken: async () => token, useAgent: false });
    const conv = ranTurn(pool, history, "answer two");
    const again = pool.resolve(parse(history));
    expect(again).not.toBe(conv);
    expect(again.freshReason).toBe("resolve-miss");
  });

  it("opens a fresh conversation when the last message differs", () => {
    const pool = new SessionPool({ getToken: async () => token, useAgent: false });
    const conv = ranTurn(pool, history, "answer two");
    const other = pool.resolve(parse([sys, u("first"), a("answer one"), u("something else")]));
    expect(other).not.toBe(conv);
    expect(other.freshReason).toBe("resolve-miss");
  });

  it("leaves a normal continuation to the reply match", () => {
    const pool = new SessionPool({ getToken: async () => token, useAgent: false });
    const conv = ranTurn(pool, history, "answer two");
    const next = pool.resolve(parse([...history, a("answer two"), u("third")]));
    expect(next).toBe(conv);
    expect(next.sentMessageCount).toBe(4);
  });

  it("marks a fresh conversation whose request carries replies as history-without-pool", () => {
    const pool = new SessionPool({ getToken: async () => token, useAgent: false });
    expect(pool.resolve(parse(history)).freshReason).toBe("history-without-pool");
  });

});
