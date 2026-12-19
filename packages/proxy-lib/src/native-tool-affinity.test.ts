import { describe, expect, it } from "vitest";
import { ManagedThreadSessionError, SessionPool } from "./handler.js";
import { ChatCompletionRequest } from "./schemas.js";

describe("native tool-result session affinity", () => {
  it("uses the parked conversation even while checkpoints advance and another session shares the opener", () => {
    const pool = new SessionPool({ useAgent: false });
    const body = ChatCompletionRequest.parse({ model: "claude-opus-5.5", messages: [{ role: "user", content: "Read the project" }] });
    const owner = pool.resolve(body.messages);
    owner.sentMessageCount = body.messages.length;
    const other = pool.resolve(body.messages);
    expect(other.session.conversationId).not.toBe(owner.session.conversationId);
    const resume = ChatCompletionRequest.parse({ model: body.model, messages: [
      ...body.messages,
      { role: "assistant", tool_calls: [{ id: "parked-read", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "parked-read", content: "contents" },
    ] });
    owner.sentMessageCount = resume.messages.length;
    owner.activeRequests = 1;
    expect(pool.resolve(resume.messages, undefined, undefined, "chat", owner.session.conversationId)).toBe(owner);
    expect(pool.size).toBe(2);
    expect(() => pool.resolve(resume.messages, undefined, "different-session", "chat", owner.session.conversationId)).toThrow(ManagedThreadSessionError);
    owner.activeRequests = 0;
  });
});
