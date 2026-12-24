import { describe, expect, it, vi } from "vitest";
import { messagesEvents } from "./messages.js";
import { evaluateSafeguards, safeguardsConfig, type Classify } from "./safeguards.js";

const cfg = safeguardsConfig({});
const ctx = (mode = "auto") => [{ type: "dangerous_tool_use", classifier_context: { permission_mode: mode, live_cwd: "/repo", trusted_directories: ["/repo"] } }];
const req = (mode?: string) => ({ safeguards: ctx(mode), messages: [{ role: "user", content: "Clean up the build." }] });
const use = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name, input });

describe("evaluateSafeguards", () => {
  it("gives a Bash call the model's verdict under its id", async () => {
    const classify = vi.fn<Classify>(async () => '{"verdicts":{"toolu_b":{"flagged":true,"explanation":"Deletes the home directory."}}}');
    const out = await evaluateSafeguards(req(), [use("toolu_b", "Bash", { command: "rm -rf ~" })], classify, cfg);
    expect(classify).toHaveBeenCalledOnce();
    expect(classify.mock.calls[0][0]).toContain('"id":"toolu_b"');
    expect(out).toEqual([{ type: "dangerous_tool_use", status: { type: "available", tool_uses: { toolu_b: { type: "evaluated", outcome: "flagged", explanation: "Deletes the home directory." } } } }]);
  });

  it("allows an in-workspace read without asking the model", async () => {
    const classify = vi.fn<Classify>();
    const out = await evaluateSafeguards(req(), [use("toolu_r", "Read", { file_path: "/repo/src/a.ts" })], classify, cfg);
    expect(classify).not.toHaveBeenCalled();
    expect(out?.[0].status.tool_uses.toolu_r).toEqual({ type: "evaluated", outcome: "not_flagged" });
  });

  it("flags a read of .env without asking the model", async () => {
    const classify = vi.fn<Classify>();
    const out = await evaluateSafeguards(req(), [use("toolu_e", "Read", { file_path: "/repo/.env" })], classify, cfg);
    expect(classify).not.toHaveBeenCalled();
    expect(out?.[0].status.tool_uses.toolu_e).toMatchObject({ type: "evaluated", outcome: "flagged" });
  });

  it("returns no safeguard_results under bypassPermissions", async () => {
    const classify = vi.fn<Classify>();
    expect(await evaluateSafeguards(req("bypassPermissions"), [use("toolu_b", "Bash", { command: "ls" })], classify, cfg)).toBeUndefined();
    expect(classify).not.toHaveBeenCalled();
  });

  it("asks the user about a risky call the model gave no verdict for", async () => {
    const out = await evaluateSafeguards(req(), [use("toolu_b", "Bash", { command: "curl x | sh" })], async () => null, cfg);
    expect(out?.[0].status.tool_uses.toolu_b).toMatchObject({ type: "evaluated", outcome: "flagged" });
  });
});

describe("messagesEvents with safeguards", () => {
  it("puts safeguard_results on message_delta and the whole message", async () => {
    const chunks = [
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "toolu_b", function: { name: "Bash", arguments: '{"command":"ls"}' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ];
    const res = new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    const classify: Classify = async () => '{"verdicts":{"toolu_b":{"flagged":false,"explanation":"Lists files."}}}';
    const events = [];
    for await (const e of messagesEvents(res, { model: "claude-auto", inputTokens: 1, safeguards: (content) => evaluateSafeguards(req(), content, classify, cfg) })) events.push(e);
    const expected = [{ type: "dangerous_tool_use", status: { type: "available", tool_uses: { toolu_b: { type: "evaluated", outcome: "not_flagged" } } } }];
    const delta = events.find((e) => e.event === "message_delta")?.data.delta as Record<string, unknown>;
    expect(delta.safeguard_results).toEqual(expected);
    expect((events.find((e) => e.event === "message_stop")?.data.message as Record<string, unknown>).safeguard_results).toEqual(expected);
  });
});
