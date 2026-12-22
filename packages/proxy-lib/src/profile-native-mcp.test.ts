import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { McpToolBridge } from "./mcp-bridge.js";
import { createNativeMcpHandler } from "./mcp-server/handler.js";
import { tryNativeTurn, type NativeConvState } from "./native-mcp.js";
import type { CopilotStream } from "@m365-copilot/core";

// A profile whose nativeMcpAgentId lives ONLY in profiles.json (no env id) must
// still get the native path: the pool must build the shared bridge, and a
// tool-bearing request served inside that profile's scope must route native and
// attach the profile's own agent id. The callbacks for its conversation resolve
// the parked call and the held turn completes.

// Keep ~/.config untouched: the registry's profiles.json and any profile dirs
// live under a temp config dir.
const tmp = mkdtempSync(join(tmpdir(), "m365-profile-native-"));
process.env.M365_CONFIG_DIR = tmp;

// Fake core ModelSession: the real native-agent precedence (currentAccount's
// agent id > the session's env id) in the getter the handler gates on, and a
// scriptable runNative that records the agent id visible in the serving scope.
// Everything else in core (profileAccount, runInAccount, the registry) stays
// real. (Test boundary: the mock loads after the env is set, hence the dynamic
// imports below.)
const seenAgentIds: string[] = [];
let nextStream: (() => CopilotStream) | null = null;
vi.mock("@m365-copilot/core", async (importActual) => {
  const actual = await importActual<typeof import("@m365-copilot/core")>();
  let ids = 0;
  class FakeModelSession {
    turnCount = 0;
    nativeTurnCount = 0;
    conversationId = `conv-${++ids}`;
    private readonly envAgentId?: string;
    constructor(options: { nativeMcpAgentId?: string } = {}) {
      this.envAgentId = options.nativeMcpAgentId;
    }
    get nativeMcp(): boolean {
      return !!(actual.currentAccount().nativeMcpAgentId ?? this.envAgentId);
    }
    newConversation() {
      this.conversationId = `conv-${++ids}`;
      this.turnCount = 0;
    }
    reset() {}
    async refreshAgent() {
      return false;
    }
    async runNative(_text: string, _model: string, _signal?: AbortSignal): Promise<CopilotStream> {
      seenAgentIds.push(actual.currentAccount().nativeMcpAgentId ?? this.envAgentId ?? "<none>");
      this.turnCount++;
      this.nativeTurnCount++;
      return (nextStream ?? (() => fakeStream(["(default)"])))();
    }
  }
  return { ...actual, ModelSession: FakeModelSession };
});

const { ModelSession } = await import("@m365-copilot/core");
const { profileAccount, runInAccount } = await import("@m365-copilot/core");
const { SessionPool } = await import("./handler.js");
const { profileRegistryFromEnv, resetProfileRegistry } = await import("./profile-registry.js");

const AGENT_P = "T_profile.copilotHarnessAgent";
const AGENT_ENV = "T_env.copilotHarnessAgent";

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
  delete process.env.M365_CONFIG_DIR;
});

beforeEach(() => {
  seenAgentIds.length = 0;
  nextStream = null;
  delete process.env.M365_PROFILES;
  delete process.env.M365_PROFILES_FILE;
  delete process.env.M365_NATIVE_MCP_AGENT_ID;
  resetProfileRegistry();
});

afterEach(() => {
  delete process.env.M365_PROFILES;
  delete process.env.M365_PROFILES_FILE;
  delete process.env.M365_NATIVE_MCP_AGENT_ID;
  resetProfileRegistry();
});

/** Write a profiles.json and point the env at it, with profiles turned on. */
function withProfilesJson(config: unknown): string {
  const path = join(tmp, `profiles-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(path, JSON.stringify(config));
  process.env.M365_PROFILES = "1";
  process.env.M365_PROFILES_FILE = path;
  resetProfileRegistry();
  return path;
}

/** A CopilotStream that yields the given deltas then ends (Success). */
function fakeStream(deltas: string[]): CopilotStream {
  const stream = (async function* () {
    for (const d of deltas) yield d;
  })() as unknown as CopilotStream;
  (stream as { result?: { value?: string } }).result = { value: "Success" };
  (stream as { fullText?: string }).fullText = deltas.join("");
  return stream;
}

function conv(session: InstanceType<typeof ModelSession>): NativeConvState {
  return { session: session as unknown as NativeConvState["session"], sentMessageCount: 0, nativeTurn: null, activeRequests: 0, lastReply: null };
}

function ctx(state: NativeConvState, body: { messages: any[]; tools?: any[] }, bridge: McpToolBridge) {
  return { bridge, chat: true as const, hasTools: !!(body.tools && body.tools.length), conv: state, body, model: "claude-opus-4.8", responseModel: "claude-opus-4.8" };
}

async function readSse(res: Response): Promise<Record<string, unknown>[]> {
  return (await res.text())
    .split("\n\n")
    .map((b) => b.replace(/^data: /, "").trim())
    .filter((b) => b && b !== "[DONE]")
    .map((b) => JSON.parse(b));
}

describe("SessionPool bridge: built when any enabled profile (or the env) has an agent id", () => {
  it("builds the shared bridge for a profile whose agent id is only in profiles.json (env unset)", () => {
    withProfilesJson({ default: "alpha", profiles: { alpha: { enabled: true, nativeMcpAgentId: AGENT_P } } });
    expect(new SessionPool().mcpBridge).not.toBeNull();
  });

  it("builds no bridge when profiles are on but no enabled profile has an agent id (env unset)", () => {
    withProfilesJson({ default: "alpha", profiles: { alpha: { enabled: true }, beta: { enabled: false, nativeMcpAgentId: AGENT_P } } });
    expect(new SessionPool().mcpBridge).toBeNull();
  });

  it("ignores a disabled profile's agent id", () => {
    withProfilesJson({ default: "alpha", profiles: { alpha: { enabled: true }, gamma: { enabled: false, nativeMcpAgentId: AGENT_P } } });
    expect(new SessionPool().mcpBridge).toBeNull();
  });

  it("still builds the bridge from the env id with profiles off (unchanged)", () => {
    process.env.M365_NATIVE_MCP_AGENT_ID = AGENT_ENV;
    expect(new SessionPool().mcpBridge).not.toBeNull();
  });

  it("builds no bridge with profiles off and no env id (unchanged)", () => {
    expect(new SessionPool().mcpBridge).toBeNull();
  });
});

describe("native routing gate under a profile scope (tryNativeTurn)", () => {
  it("routes a tool request native when the serving profile carries the agent id (env unset)", () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const state = conv(new ModelSession());
    const body = { messages: [{ role: "user", content: "read it" }], tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }] };
    const scope = profileAccount("route_on", { nativeMcpAgentId: AGENT_P });
    const res = runInAccount(scope, () => tryNativeTurn(ctx(state, body, bridge)));
    expect(res).not.toBeNull();
  });

  it("does not route native for a profile without an agent id (env unset)", () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const state = conv(new ModelSession());
    const body = { messages: [{ role: "user", content: "read it" }], tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }] };
    const scope = profileAccount("route_off");
    const res = runInAccount(scope, () => tryNativeTurn(ctx(state, body, bridge)));
    expect(res).toBeNull();
  });

  it("routes native from the env id with no profile scope (unchanged)", () => {
    const bridge = new McpToolBridge({ timeoutMs: 1000 });
    const state = conv(new ModelSession({ nativeMcpAgentId: AGENT_ENV }));
    const body = { messages: [{ role: "user", content: "read it" }], tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }] };
    const res = tryNativeTurn(ctx(state, body, bridge));
    expect(res).not.toBeNull();
  });
});

describe("profile-only native request + MCP callback path", () => {
  it("serves native with the profile's agent id; a tools/call resolves the parked call and the turn completes", async () => {
    const bridge = new McpToolBridge({ timeoutMs: 2000 });
    const mcp = createNativeMcpHandler(bridge);
    const session = new ModelSession({ nativeMcpAgentId: AGENT_ENV }); // env id present on the session
    const state = conv(session);
    const cid = session.conversationId;

    // The held turn: stream a line, then wait for the continuation to release it.
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    nextStream = () => {
      const s = (async function* () {
        yield "before";
        await gate;
        yield "after";
      })() as unknown as CopilotStream;
      (s as { result?: { value?: string } }).result = { value: "Success" };
      return s;
    };

    const body1 = { messages: [{ role: "user", content: "read it" }], tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }] };

    // Turn 1, served inside the profile's scope (profile id overrides the env id).
    const scope = profileAccount("callback_profile", { nativeMcpAgentId: AGENT_P });
    const res1 = await runInAccount(scope, () => tryNativeTurn(ctx(state, body1, bridge)))!;

    // Microsoft's orchestrator posts tools/call to /mcp for this conversation.
    const transport = new StreamableHTTPClientTransport(new URL("http://proxy.local/mcp"), {
      fetch: (url: string | URL, init?: RequestInit) =>
        mcp.fetch(new Request(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), "x-microsoft-ai-conversationid": cid } })),
    });
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(transport);
    const callP = client.callTool({ name: "read", arguments: { path: "/x" } });

    const chunks1 = await readSse(res1);
    const toolChunk = chunks1.find((c) => (c.choices as any)?.[0]?.delta?.tool_calls);
    expect(toolChunk).toBeDefined();
    const call = (toolChunk!.choices as any)[0].delta.tool_calls[0];
    expect(call.function.name).toBe("read");
    expect((chunks1[chunks1.length - 1].choices as any)[0].finish_reason).toBe("tool_calls");
    // The agent id attached while serving is the profile's own, not the env id.
    expect(seenAgentIds).toEqual([AGENT_P]);

    // Turn 2: the OpenAI client returns the tool result; the held turn resumes.
    // A real harness resends the tools on every turn, so the continuation still
    // has tools (hasTools true) and routes native.
    const body2 = {
      messages: [
        { role: "user", content: "read it" },
        { role: "assistant", content: "before", tool_calls: [{ id: call.id, function: { name: "read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: call.id, content: "file contents" },
      ],
      tools: body1.tools,
    };
    const res2 = await runInAccount(scope, () => tryNativeTurn(ctx(state, body2, bridge)))!;

    // The orchestrator's tools/call now returns the client's result.
    const result = await callP;
    expect(JSON.stringify(result.content)).toContain("file contents");
    release();

    const chunks2 = await readSse(res2);
    const content = chunks2.map((c) => (c.choices as any)?.[0]?.delta?.content).filter(Boolean).join("");
    expect(content).toContain("after");
    expect((chunks2[chunks2.length - 1].choices as any)[0].finish_reason).toBe("stop");
    expect(state.nativeTurn).toBeNull();
    await client.close();
  });
});
