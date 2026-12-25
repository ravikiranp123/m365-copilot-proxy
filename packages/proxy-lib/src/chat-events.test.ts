import { describe, expect, it } from "vitest";
import { chatEvents, type ChatEvent } from "./chat-events.js";

function sse(chunks: unknown[], done: boolean): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : "");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}
const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
  object: "chat.completion.chunk",
  choices: [{ index: 0, delta, finish_reason: finish }],
});
async function collect(res: Response): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const e of chatEvents(res)) out.push(e);
  return out;
}

describe("chatEvents", () => {
  it("reports a stream that closes with no [DONE] and no finish_reason as an error, not a stop", async () => {
    const events = await collect(sse([chunk({ content: "Part" })], false));
    expect(events.map((e) => e.kind)).toEqual(["text", "error"]);
    expect(events.at(-1)).toMatchObject({ kind: "error", message: "upstream stream ended before completion" });
  });

  it("keeps the finish_reason a stream ends with", async () => {
    const events = await collect(sse([chunk({ content: "Hi" }), chunk({}, "length")], true));
    expect(events.at(-1)).toMatchObject({ kind: "finish", reason: "length" });
  });

  it("finishes as stop on [DONE] with no finish_reason", async () => {
    const events = await collect(sse([chunk({ content: "Hi" })], true));
    expect(events.at(-1)).toMatchObject({ kind: "finish", reason: "stop" });
  });
});
