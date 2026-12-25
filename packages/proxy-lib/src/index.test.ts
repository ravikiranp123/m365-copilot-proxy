import { afterAll, beforeAll, describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentAccount } from "@m365-copilot/core";
import type * as ResponsesModule from "./responses.js";
import type * as MessagesModule from "./messages.js";

// Only the two native endpoints' handlers are replaced (offline); the live suite
// below uses /v1/chat/completions and /v1/models, which stay real.
const served = () => new Response(JSON.stringify({ profile: currentAccount().name }), { headers: { "Content-Type": "application/json" } });
vi.mock("./responses.js", async (importActual) => ({ ...(await importActual<typeof ResponsesModule>()), handleResponses: vi.fn(async () => served()) }));
vi.mock("./messages.js", async (importActual) => ({ ...(await importActual<typeof MessagesModule>()), handleMessages: vi.fn(async () => served()) }));

import { createApp, type FetchApp } from "./index.js";
import { resetProfileRegistry } from "./profile-registry.js";

// This whole suite hits real M365 (auth, WS, agent creation, ~600-msg quota),
// so it has to be opt-in. Without the guard, `pnpm test` waits 2 min for an
// interactive login that no automated runner can provide. Matches the
// convention in tools.test.ts (none of those tests need M365_LIVE because
// they're pure).
const LIVE = process.env.M365_LIVE === "1";

const tools = [
  {
    type: "function" as const,
    function: {
      name: "bash",
      description: "Run a shell command and return its output",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "The command to run" },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "read_file",
      description: "Read the contents of a file at the given path",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Absolute path to the file" },
        },
        required: ["path"],
      },
    },
  },
];

function chatRequest(messages: Array<{ role: string; content?: string; tool_calls?: unknown[]; tool_call_id?: string; name?: string }>) {
  return new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "m365-copilot",
      messages,
      tools,
    }),
  });
}

describe("native endpoints route a request without a model when profiles are on", () => {
  let dir: string;
  let app: FetchApp;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "index-profiles-"));
    const profilesFile = join(dir, "profiles.json");
    writeFileSync(profilesFile, JSON.stringify({ default: "ato", profiles: { ato: { enabled: true, nativeMcpAgentId: "agent" } } }));
    vi.stubEnv("M365_PROFILES", "1");
    vi.stubEnv("M365_PROFILES_FILE", profilesFile);
    vi.stubEnv("M365_NATIVE_MCP_AGENT_ID", "");
    resetProfileRegistry();
    app = createApp();
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    resetProfileRegistry();
    rmSync(dir, { recursive: true, force: true });
  });
  const post = (path: string, body: unknown) => app.fetch(new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));

  it("POST /v1/responses with tools and no model is served on the profile", async () => {
    const res = await post("/v1/responses", { input: "hi", tools: [{ type: "function", name: "read", parameters: { type: "object", properties: {} } }] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ profile: "ato" });
  });

  it("POST /v1/messages with tools and no model is served on the profile", async () => {
    const res = await post("/v1/messages", { max_tokens: 100, messages: [{ role: "user", content: "hi" }], tools: [{ name: "read", input_schema: { type: "object", properties: {} } }] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ profile: "ato" });
  });
});

describe.skipIf(!LIVE)("proxy-lib e2e with tools (live)", () => {
  const app = createApp();

  it("should handle a chat completion with tools defined", async () => {
    const res = await app.fetch(
      chatRequest([
        { role: "user", content: "what npm deps do i have in this folder? use your bash and read_file tools to find out. start by running cat package.json" },
      ]),
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    console.log("Turn 1:", JSON.stringify(body, null, 2));

    const choice = body.choices[0];
    expect(choice.message.role).toBe("assistant");

    // M365 Copilot may or may not follow our tool-calling protocol.
    // If it does produce a tool call, do a follow-up turn.
    if (choice.finish_reason === "tool_calls" && choice.message.tool_calls?.length > 0) {
      const toolCall = choice.message.tool_calls[0];
      console.log(`Tool call: ${toolCall.function.name}(${toolCall.function.arguments})`);

      // Simulate tool execution
      let toolResult: string;
      if (toolCall.function.name === "bash") {
        const args = JSON.parse(toolCall.function.arguments);
        const { execSync } = await import("node:child_process");
        try {
          toolResult = execSync(args.command, { cwd: process.cwd(), encoding: "utf-8" }).trim();
        } catch (e: any) {
          toolResult = e.stderr || e.message;
        }
      } else if (toolCall.function.name === "read_file") {
        const args = JSON.parse(toolCall.function.arguments);
        const { readFileSync } = await import("node:fs");
        try {
          toolResult = readFileSync(args.path, "utf-8");
        } catch (e: any) {
          toolResult = e.message;
        }
      } else {
        toolResult = `Unknown tool: ${toolCall.function.name}`;
      }
      console.log("Tool result:", toolResult.slice(0, 500));

      // Turn 2: send tool result back
      const res2 = await app.fetch(
        chatRequest([
          { role: "user", content: "what npm deps do i have in this folder? use your bash and read_file tools to find out. start by running cat package.json" },
          {
            role: "assistant",
            content: choice.message.content,
            tool_calls: choice.message.tool_calls,
          },
          {
            role: "tool",
            tool_call_id: toolCall.id,
            name: toolCall.function.name,
            content: toolResult,
          },
        ]),
      );

      expect(res2.status).toBe(200);
      const body2 = await res2.json();
      console.log("Turn 2:", JSON.stringify(body2, null, 2));

      const choice2 = body2.choices[0];
      expect(choice2.message.content).toBeTruthy();
    } else {
      // Model responded with plain text — still a valid response
      console.log("Model responded without tool calls (M365 Copilot overrode tool-calling protocol)");
      expect(choice.message.content).toBeTruthy();
    }
  }, 120_000);

  it("should return models list", async () => {
    const res = await app.fetch(new Request("http://localhost/v1/models"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.object).toBe("list");
    expect(body.data.length).toBeGreaterThan(0);
    expect(body.data[0].id).toBeTruthy();
  });

  it("should return health check", async () => {
    const res = await app.fetch(new Request("http://localhost/health"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("ok");
  });
});
