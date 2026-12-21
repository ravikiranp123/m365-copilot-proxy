# Native MCP Declarative Agents (`RemoteMCPServer`)

The proxy's native tool-calling mode (`M365_NATIVE_MCP_AGENT_ID`) uses an installed Microsoft 365 **Declarative Agent** whose `RemoteMCPServer` plugin (`functions: []`, `run_for_functions: ["*"]`) points to the proxy's `POST /mcp` endpoint (`McpToolBridge`).

Unlike the proxy's prompt-emulated Copilot Studio agent (`T_{titleId}.{botId}.gpt.default`, auto-provisioned via `minimalBots`), this agent must be packaged and uploaded to the M365 tenant so M365's orchestrator calls back to `POST /mcp` (`server/discover` → `tools/list` → `tools/call`) with the OpenAI client's `body.tools`.

## Installed Agents (`ato` tenant)

Two permanent agents are kept installed in the `ato` tenant — one for normal proxy traffic, one for isolated dev testing:

| Role | Name | Agent ID (`M365_NATIVE_MCP_AGENT_ID`) | MCP Endpoint URL | Local Package / Notes |
| --- | --- | --- | --- | --- |
| **Prod (proxy)** | `Sentinel MCP Probe` | `T_d1b6d42b-f628-706a-ccfb-19ad2931e6d5.sentinelMcpAgent` | `https://wealth-tensor.ravimakes.com/mcp` | Built by [scripts/da-app/build-remote-mcp-probe.mjs](file:///Users/ravi/projects/proxies/m365-copilot-proxy/scripts/da-app/build-remote-mcp-probe.mjs) (`pkg-remote-mcp-prod/`, App ID `83281b5e-791c-4b44-8f04-638ec45b2ea9`, namespace `sentinelmcp`). Configured on the `ato` profile (`:4142`, forwarded by gateway `:4141`). |
| **Dev (isolated test)** | `Sentinel MCP Dev` | `T_07fe4f66-be92-eb58-39fe-2068c4662939.sentinelMcpDevAgent` | `https://wealth-tensor-dev.ravimakes.com/mcp` | [scripts/da-app/pkg-remote-mcp/](file:///Users/ravi/projects/proxies/m365-copilot-proxy/scripts/da-app/pkg-remote-mcp) / `sentinel-remote-mcp-dev.zip` (manifest App ID `61b5a977-568f-4940-9b1f-c9a48f96dca0`, namespace `sentinelmcpdev`). Points to local port `:4241` (e.g. `node scripts/sentinel-server.mjs 4241` or an isolated test proxy) so dev probes never hit prod. |

## How to Configure

### 1. Standalone proxy (`.env` or shell)

Run the standalone proxy with both `M365_TRANSPORT=chathub` (needed for multi-turn native MCP) and `M365_NATIVE_MCP_AGENT_ID`:

```sh
M365_TRANSPORT=chathub \
M365_NATIVE_MCP_AGENT_ID=T_d1b6d42b-f628-706a-ccfb-19ad2931e6d5.sentinelMcpAgent \
pnpm proxy
```

Optional: `M365_NATIVE_MCP_TIMEOUT_MS` (default `10800000` ms, 3 h) controls how long `/mcp` waits for the client's tool result before failing the tool call.

### 2. Multi-profile gateway (`config/profiles.json`)

To configure a profile for native MCP in `config/profiles.json` (recommended single source of truth for per-account transport and agent settings):

```json
{
  "profiles": {
    "ato": {
      "port": 4142,
      "env": {
        "M365_TRANSPORT": "chathub",
        "M365_NATIVE_MCP_AGENT_ID": "T_d1b6d42b-f628-706a-ccfb-19ad2931e6d5.sentinelMcpAgent"
      }
    }
  }
}
```

Important notes for the multi-profile gateway:
- **Worker transport selection:** [scripts/profiles.ts](../scripts/profiles.ts) strips inherited `M365_TRANSPORT` (`ACCOUNT_PRIVATE_ENV`), applies `profile.env` from `config/profiles.json`, and falls back to `streamhub` when omitted. [packages/proxy/lib/managed-runtime.ts](../packages/proxy/lib/managed-runtime.ts#L110) accepts `"streamhub"` or `"chathub"` on `M365_ROLE="worker"`, so `"M365_TRANSPORT": "chathub"` can be set per profile in `config/profiles.json` while other workers stay on `"streamhub"`. Under `"streamhub"`, `managedThread` workers remain limited to Turn 0 (unlike unmanaged `!managed` sessions, which rotate `session.newConversation()` on Turn > 0).
- **Single native-MCP worker for unmanaged callers:** Keep `M365_NATIVE_MCP_AGENT_ID` set on **only one** worker behind the gateway if you send unmanaged (non-`managedThread`) requests. [packages/proxy/routes/mcp.post.ts](../packages/proxy/routes/mcp.post.ts) routes `managedThread` callbacks by `x-microsoft-ai-conversationid`, and falls back to matching the unique profile with `M365_NATIVE_MCP_AGENT_ID` (rejecting mismatched `x-microsoft-ai-agentid` with `403`).

### 3. Transport Requirement (`chathub` vs `streamhub`)

- **Use `M365_TRANSPORT=chathub` for multi-turn native MCP.** Both dynamic (`sentinelMcpDevAgent`) and static/pinned (`RemoteMCPServer` `mcp_tool_description`) agents preserve `tools/call` across Turn 0 and follow-up turns on Chathub (`docs/native-mcp-tool-loss.md`).
- **StreamHub drops native MCP tools on Turn >= 1** (`turnCountServer >= 2`, `mcpMethods=[]`) for both dynamic and static/pinned agents (`docs/streamhub-tool-seeding.md`). In unmanaged (`!managed`) sessions, [packages/proxy-lib/src/handler.ts](../packages/proxy-lib/src/handler.ts) works around this on StreamHub by calling `session.newConversation()` on follow-up user turns (`session.turnCount > 0`) and replaying full history as a fresh Turn 0.

## Creating / Updating an Agent Package

1. Ensure an HTTPS tunnel exposes `<origin>/mcp` to Microsoft 365 (for prod: `https://wealth-tensor.ravimakes.com/mcp`; for dev `:4241`: `https://wealth-tensor-dev.ravimakes.com/mcp`).
2. Build a zip with dynamic discovery (`functions: []`, `run_for_functions: ["*"]`, `RemoteMCPServer`, `auth: { type: "None" }`):
   ```sh
   node scripts/da-app/build-remote-mcp-probe.mjs https://<public-tunnel-origin> <version> <output.zip>
   ```
   *(Do not reuse the prod script's output directory if editing dev manifests separately — prod writes into `scripts/da-app/pkg-remote-mcp-prod/`, whereas the dev package lives in `scripts/da-app/pkg-remote-mcp/`.)*
3. Upload or update in **Microsoft 365 Admin Center** → **Agents → All agents → Add agent** (or **Update in store** on an existing agent's detail page).
4. From the deployed agent's detail URL (`#/agents/all/:/agentdetails/T_<titleId>`), combine `<titleId>` with `copilotAgents.declarativeAgents[0].id` from `manifest.json` to form `T_<titleId>.<agentId>` and set it as `M365_NATIVE_MCP_AGENT_ID`.

For first-time testing against an isolated server (without disturbing prod):
```sh
node scripts/sentinel-server.mjs 4241
M365_SECRETS_FILE=~/.config/opencode-m365/profiles/ato/secrets.json \
M365_CACHE_FILE=~/.config/opencode-m365/profiles/ato/msal-cache.json \
M365_AVOID_THROTTLING=1 \
node scripts/da-app/streamhub-multiturn-probe.mjs --arm=chathub-ctrl
```
