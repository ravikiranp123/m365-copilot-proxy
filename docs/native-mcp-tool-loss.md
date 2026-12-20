# Native MCP Tool Loss Investigation (`sentinelMcpAgent` on StreamHub)

Date: 2026-12-15
Primary session examined: OMP `01a278c1-a0ef-730d-a928-d41b3650d1df` (*"Inspect prompt and verify native MCP tool usage"*)
Logs examined: `/Users/ravi/.config/opencode-m365/profiles/ato/debug.log` (lines 199800–214120)

---

## 1. Proxy / `proxyctl` Agent Configuration Audit

- `/Users/ravi/projects/proxies/.proxyctl/proxies.toml` starts M365 via `pnpm profiles start all` (no agent env var in `proxies.toml`; agent config is per-profile).
- `config/profiles.json` sets `M365_NATIVE_MCP_AGENT_ID: "T_d1b6d42b-f628-706a-ccfb-19ad2931e6d5.sentinelMcpAgent"` on `ato` (`:4142`) only (`fritz`, `t10011`, `h2564` do not set it).
- `scripts/profiles.ts` preserves `M365_NATIVE_MCP_AGENT_ID` when building worker env (verified via `pnpm profiles env ato`).
- `packages/proxy/routes/mcp.post.ts` on gateway `:4141` forwards `POST /mcp` to the sole native-MCP worker (`ato` on `:4142`) when `x-microsoft-ai-conversationid` is present (`POST http://127.0.0.1:4141/mcp` returned `200 OK` with tool list).
- `ato/debug.log` confirms `threadLevelGptId: {"id":"T_d1b6d42b-f628-706a-ccfb-19ad2931e6d5.sentinelMcpAgent","source":"MOS3"}` was sent on every tool-bearing turn, including failing turns.

### Prod vs Dev Sentinel Agents (Audited — No Runtime Mix-Up)

| Field | Prod (`:4141` → `ato` `:4142`) | Dev (`:4241` / `wealth-tensor-dev.ravimakes.com`) |
| --- | --- | --- |
| Declarative Agent ID | `T_d1b6d42b-f628-706a-ccfb-19ad2931e6d5.sentinelMcpAgent` | `T_07fe4f66-be92-eb58-39fe-2068c4662939.sentinelMcpDevAgent` |
| Teams App ID | `83281b5e-791c-4b44-8f04-638ec45b2ea9` | `61b5a977-568f-4940-9b1f-c9a48f96dca0` (manifest) / `a319e1aa-c348-4cbe-a48b-970c14ebeade` (MOS3 runtime) |
| Name / Namespace | `Sentinel MCP Probe` / `sentinelmcp` | `Sentinel MCP Dev` / `sentinelmcpdev` |
| Action ID | `sentinelMcpAction` | `sentinelMcpDevAction` |
| Active in `config/profiles.json` | Yes (`ato.env.M365_NATIVE_MCP_AGENT_ID`) | No (dev-only testing on `:4241`) |

- **No runtime mix-up**: `config/profiles.json` binds `ato` exclusively to prod (`T_d1b6d42b…sentinelMcpAgent`), and `packages/proxy/routes/mcp.post.ts:32` rejects mismatched `x-microsoft-ai-agentid` headers with `403`.
- **Build-script footgun**: `scripts/da-app/build-remote-mcp-probe.mjs:15` writes prod manifests into `scripts/da-app/pkg-remote-mcp/`, which currently holds the dev (`sentinelMcpDevAgent`) package. Re-running that script overwrites the dev package directory unless separated (e.g. `pkg-remote-mcp-prod` vs `pkg-remote-mcp-dev`).

---

## 2. Primary Root Cause: `turn >= 1` (`isStartOfSession: false`) Drops `api_tool_call_tool` (0/14)

Full scan of all 39 `sentinelMcpAgent` runs in `/Users/ravi/.config/opencode-m365/profiles/ato/debug.log`:

| M365 turn (`isStartOfSession`) | Total runs | `MCP server/discover` | `MCP tools/list` | `MCP tools/call` |
| --- | ---: | ---: | ---: | ---: |
| `turn=0` (`true`) | 25 | 11 | 10 | 10 |
| `turn=1` (`false`) | 10 | **0** | **0** | **0** |
| `turn=2` (`false`) | 4 | **0** | **0** | **0** |

### Live Controlled Reproduction via `omp` (`default/claude-fable-5.1`)

| Test | `omp` prompt | M365 `cid` & `turn` | MCP callbacks | Observed reply |
| --- | --- | --- | --- | --- |
| **A** | Fresh: `"read /tmp/omp-repro/secret.txt using the read tool and print its exact contents"` | `a7563b2b`, `turn=0` | **0** | *"I don’t have access to the repository/file-system `read` tool in this chat"* |
| **B** | Fresh: `"read /tmp/omp-repro/secret.txt using sentinel mcp read tool and print its exact contents"` | `d23d71e5`, `turn=0` | `discover` → `tools/list` (13) → `tools/call read` | `SECRET_TOKEN_98421` |
| **C** | `-c` same session: `"now run \`uname -s\` using bash and print the exact stdout"` | `d23d71e5`, `turn=1` | **0** | *"I’ll run `uname -s` and return the exact stdout."* (stalled, no tool call) |
| **D** | `-c` same session: `"use sentinel mcp bash tool to run \`uname -s\` and print the exact stdout"` | `d23d71e5`, `turn=2` | **0** | *"In the previous turn, the MCP read result was already provided by the connected tool layer, **but I do not have a callable `api_tool_call_tool` tool available here** to execute a new `sentinelmcp_bash` command myself."* |

**Conclusion:** This disproves the earlier hypothesis from session `01a2753e` (that Sydney cached tools on turn 0 and the model simply chose prose on turn 1). M365 retained conversation history (`numUserMessagesInConversation: 3`, recalled turn 0's read output), but **Sydney's orchestrator did not expose `api_tool_call_tool` to the model on `turn >= 1` (`isStartOfSession: false`)**.

Suspect code: `packages/core/src/session.ts:1241-1272` (`sendStreamHubChat`), which sends `isStartOfSession: isFirst`, `subscribe: { action: "create" }`, `threadLevelGptId`, `gpts`, and `plugins: []`. Needs comparison against a real M365 Web GUI 2-turn WebSocket capture.

---

## 3. Why Session `01a278c1` Worked for 4 Turns and Suddenly Lost Tools

Four interacting defects produced the observed sequence (`ato/debug.log` lines `202000–211385`):

1. **Turns 1–4 & 7a only had tools by accident because `SessionPool` repeatedly failed to continue and opened fresh `turn=0` threads.**
   - After every assistant reply, OMP fires an ephemeral `<composer-prediction>` side-channel request containing:
     ```
     Ephemeral side-channel turn; reuses current conversation context.
     Tool catalog attached only to keep prompt cache warm; tools NOT available this turn.
     Do NOT emit tool calls; reply plain text only. Tool calls discarded without execution.
     ```
   - `SessionPool.fingerprint()` (`packages/proxy-lib/src/handler.ts:528-534`) hashes `(sessionKey, toolNames, firstUser)`. Because OMP keeps the full tool catalog attached, composer-prediction gets the **exact same fingerprint (`1199201391`)** as the main chat.
   - Whenever `SessionPool.resolve()` matched, composer-prediction **hijacked** the live M365 conversation (`5cf945ae` L202175, `89dbc771` L209063, `44e549df` L209679, `e185555b` L210820, `fde56535` L211380), mutating `sentMessageCount`/`lastReply` and injecting `"tools NOT available this turn"` into M365's server-side thread.
   - When it didn't match (`384ff3be` at `08:14:17`), it started a fresh `turn=0` that called `bash` (`call_7909…`); OMP discarded the tool call, so `POST /mcp` hung parked for **120 s** until timeout (`L205256`).
   - Result: a 6-turn chat spawned **12 separate M365 conversations** (`5cf945ae`…`e185555b`). Turns 2, 3, 4, and 7a accidentally ran as `turn=0` replaying Turn 1's opener (`"verify that you can use tools here. with sentinel mcp"`), which re-triggered MCP discovery each time.

2. **Turn 6b (`08:24:07`, `gpt-6.3-astra`) — Native MCP skips the model-switch reset and drops prior assistant prose.**
   - `packages/proxy-lib/src/handler.ts:846-922` returns early for native MCP, **before** the model-switch check at `packages/proxy-lib/src/handler.ts:947-957` (`conv.servedModel !== model`).
   - Rewinding and switching from `claude-fable-5.1` to `gpt-6.3-astra` matched Turn 2's stale `claude-fable-5.1` thread (`cid=fde56535`) and ran `gpt-6.3-astra` on it as **`turn=1`** (`isStartOfSession: false`, `L210857`):
     - Zero MCP callbacks (`api_tool_call_tool` dropped on `turn=1`).
     - `formatNativeMcpPrompt` (`packages/proxy-lib/src/mcp-bridge.ts:169`: `if (content && isFirstTurn) parts.push(...)`) dropped both the system prompt and all assistant prose from Turns 3, 4, and 5.
     - `gpt-6.3-astra` replied: *"I can't confirm that a worktree or agent was created from the tools available in this turn."*

3. **`turn=0` plugin selection fails without an explicit cue (Turn 6a `44e549df` & Test A `a7563b2b`).**
   - `ai-plugin.json` declares `"functions": []` (dynamic MCP discovery), so M365's router decides whether to call `server/discover`/`tools/list` using only `name_for_human` and `description_for_model`.
   - Test A (`"using the read tool"`) triggered 0 MCP callbacks; Test B (`"using sentinel mcp read tool"`) immediately triggered `server/discover` → `tools/list` → `tools/call read`.

4. **Turn 7a (`c509c811`) Orca refusal even with MCP active.**
   - Turn 7a did invoke `bash` (`git log`), yet refused Orca worktree creation because `orca` is a CLI via `bash` (documented in `skill://orca-cli`), not a dedicated tool in `tools/list`. Turn 8a (`e185555b`) replayed two prior refusals and never triggered MCP discovery.

---

## 4. Orca Browser Web GUI Capture (Turn 1 vs Turn 2) & Controlled Protocol Probes

Captured live on Orca browser tab `444af14f-eccf-49b1-b161-4816cb5d89e8` (`https://copilot.cloud.microsoft/chat/agent/T_07fe4f66-be92-eb58-39fe-2068c4662939.sentinelMcpDevAgent`, `ATO Admin Sales Demo`) backed by a local mock MCP server on `127.0.0.1:4241` behind `https://wealth-tensor-dev.ravimakes.com/mcp`.

### Key Discovery: M365 Web GUI Uses `Chathub` (Not `StreamHub`) for Declarative Agents

| Wire field | M365 Web GUI (Turn 1 & Turn 2 — **both worked**) | `packages/core/src/session.ts` (`StreamHub` — `turn>=1` **0/14**) |
| --- | --- | --- |
| Endpoint | `wss://substrate.office.com/m365Copilot/Chathub/<oid>@<tid>` | `wss://substrate.svc.cloud.microsoft/m365Copilot/StreamHub/<oid>@<tid>` |
| Query `gptId` | `T_07fe4f66-…sentinelMcpDevAgent@MOS3` | **Missing** |
| Query `agent` | `Agent` | `work` (StreamHub) / `web` (Chathub) |
| Query `variants` | Includes `EnableMcpServerWidgets,feature.EnableMcpServerWidgets,EnableRequestPlugins` | `streamhub11` only |
| `subscribe` frame | None (Chathub) | `subscribe { topicId, action: "create" }` every turn |
| `gpts[0]` | `{ id, source: "MOS3", version: "1.0.0", clientOverrides: { capabilities: [] }, metaOSGlobalIdentifier: {…} }` | `{ id, source: "MOS3", version: "1.0.0", isExternal: true }` |
| `plugins` | Omitted | `[]` |
| `allowedMessageTypes` | Includes `TriggerPlugin`, `HintInvocation`, `TriggerConfirmation`, `ResumeInvokeAction`, `TriggerExtension`, `CompleteExtension` | Missing on StreamHub |

Turn 1 vs Turn 2 diff in the Web GUI (`cid=9ee78e90`): **identical** except per-request IDs (`chatsessionid`, `clientrequestid`, `clientCorrelationId`, `requestId`, `traceId`) and `message.text`. Turn 2 triggered `server/discover` → `tools/list` → `tools/call(bash)` and returned `CMD_BETA_222`.

### Controlled Multi-Turn Probes (`ato` token → `sentinelMcpDevAgent` → `:4241`)

| Arm | Transport & Payload | Tone | Prompt cue | Turn 0 (`turnNum=1`) | Turn 1 (`turnNum=2`, same `cid`) |
| --- | --- | --- | --- | --- | --- |
| **3a** | StreamHub + `gptId` + `agent=Agent` + `isExternal:true` | `Claude_Fable` | `"Sentinel MCP Dev"` | `discover` → `list` → `call(bash)` | **FAIL** — 0 MCP calls, replayed T0 (`turnNum=1`) |
| **3c** | StreamHub shipping payload + `isStartOfSession:true` on T1 | `Claude_Fable` | `"Sentinel MCP Dev"` | `discover` → `list` → `call(run_cmd)` | **FAIL** — 0 MCP calls, **leaked raw tool token**: `=api_tool_call_tool 】【。】【”】【json {"tool_name":"sentinelmcpdev_run_cmd",…}` |
| **S1** | StreamHub + **all** web-GUI fields (`gptId`, `agent=Agent`, `EnableMcpServerWidgets`/`EnableRequestPlugins`, `clientOverrides`, `plugins` omitted, proper `requestId` filtering) | `Claude_Fable` | **None** | **PASS** — `discover` → `list` → `call(run_cmd)` → `CMD_BETA_222` | **FAIL** — 0 MCP calls, **leaked raw Harmony tool token**: `to=api_tool_call_tool 】【：】【“】【json {"tool_name":"sentinelmcpdev_run_cmd",…}` then *"command-execution tool is not currently available to me"* |
| **3b** | Chathub + `gptId` + `agent=Agent` + `webGpt` (`metaOSGlobalIdentifier`) | `Claude_Fable` | `"Sentinel MCP Dev"` | `discover` → `list` → `call(run_cmd)` → `CMD_BETA_222` | **PASS** — `discover` → `list` → `call(run_cmd)` → `CMD_BETA_222` |
| **4a** | Chathub + `gptId` + `agent=Agent` + minimal `gpts` (no `metaOSGlobalIdentifier`) | `Claude_Fable` | **None** | `discover` → `list` (declined secret by name) | **PASS** — `discover` → `list` → `call(run_cmd)` → `CMD_BETA_222` |
| **4b** | Chathub + `gptId` + `agent=Agent` + minimal `gpts` (no `metaOSGlobalIdentifier`) | `Gpt_63_Astra_Reasoning` | **None** | **PASS** — `discover` → `list` → `call(read_secret)` → `SECRET_ALPHA_111` | **PASS** — `discover` → `list` → `call(run_cmd)` → `CMD_BETA_222` |

### Model Identity Check (Chathub vs StreamHub with `sentinelMcpDevAgent` on `ato`)

| Transport | Requested tone | Model self-ID & knowledge cutoff |
| --- | --- | --- |
| StreamHub | `Claude_Fable` | **GPT-5 chat** · June 2024 *(silently downgraded — also confirmed by OpenAI Harmony tool tokens in S1/3c)* |
| Chathub | `Claude_Fable` | **GPT-5 chat** *(same silent downgrade)* |
| StreamHub | `Gpt_63_Astra_Reasoning` | **GPT-6 reasoning** · December 2025 |
| Chathub | `Gpt_63_Astra_Reasoning` | **GPT-6 reasoning** · December 2025 |

**Root cause settled:**
1. **Why `turn >= 1` drops tools on StreamHub (server-side StreamHub limitation):** Even with every web-GUI field (`gptId`, `agent=Agent`, `EnableMcpServerWidgets`/`EnableRequestPlugins`, `clientOverrides`, `plugins` omitted) and strict `requestId` filtering (Arm S1), StreamHub `turn=0` works **without any cue**, while `turn=1` (`turnNum=2`) **never binds the `RemoteMCPServer` tool interceptor** — the model literally emits raw `to=api_tool_call_tool 】【：】【“】【json ...` tokens into text and then says the tool is unavailable.
2. **Inline tool seeding (`gptDefinitions` / `plugins`):** Disproved in `docs/hypotheses.md` (H-NATIVE-7): M365 ignores inline external tool definitions; `RemoteMCPServer` tools must be loaded via `server/discover` → `tools/list` on a sideloaded MOS3 agent.
3. **Two viable multi-turn options:**
   - **Option A — `Chathub` (`gptId`, `agent=Agent`, `EnableMcpServerWidgets`/`EnableRequestPlugins`):** Keeps one server-side conversation across all turns (no fresh-thread burn, no history replay) and runs `server/discover` → `tools/list` → `tools/call` on every turn with zero cue. For `Gpt_63_Astra_Reasoning` on `ato`, Chathub and StreamHub serve the same `GPT-6 reasoning` (Dec 2025) model.
   - **Option B — Stay on `StreamHub` with fresh `turn=0` per user turn (history replay):** Adding `gptId`, `agent=Agent`, and `EnableMcpServerWidgets`/`EnableRequestPlugins` fixes StreamHub `turn=0` activation without a cue (Arm S1 T0). Because a single `turn=0` supports unlimited sequential MCP tool calls within one user turn, opening a fresh `cid` on each new user turn (with full history replay) keeps StreamHub working — at the cost of burning 1 fresh M365 thread per user turn (F13 thread-rate throttle) and replaying full history each user turn.
4. **Why `claude-fable-5.1` felt dumb on `ato`:** Not Chathub vs StreamHub — on `ato` (`Starter`, `OfficeWebIncludedCopilot`) with a MOS3 declarative agent, `Claude_Fable` is **silently downgraded to GPT-5 chat (June 2024)** on **both** StreamHub and Chathub (visible both in self-ID and in the leaked OpenAI Harmony tokens). `Gpt_63_Astra_Reasoning` is NOT downgraded on either transport.

---

## 5. Aux / Side-Channel Reference Patterns (`../copilot-agent-proxy/`)

Reviewed `../copilot-agent-proxy/src/session/classify.ts`, `src/aux/backend.ts`, `docs/omp-integration.md`, and `configs/omp/copilot-proxy-identity.ts`:
- **Explicit request classes (`main | subagent | aux | btw | compaction`)**:
  - `copilot-proxy-identity.ts` tags OMP turns via `metadata.omp_request_class` (`turn`, `subagent`, `side`), and detects `/btw` / `ctx.runEphemeralTurn` via the `context` hook (`developer(agent)` + `user(agent)`). Note: `copilot-proxy-identity.ts:48` only matched `/^<btw>/` and did not match `<composer-prediction>`; also `openai-completions` clients don't always preserve Responses `metadata`.
  - Tool-less OMP background requests (`Memory-stage-one extractor`, title, compaction) bypass `before_provider_request` and arrive with `toolsCount === 0` → classified as `aux`, never touching the main conversation ledger.
- **Required handling in `m365-copilot-proxy`**:
  - Treat both `metadata.omp_request_class === "side"` AND requests whose trailing user/developer messages carry `Ephemeral side-channel turn` / `<composer-prediction>` / `<btw>` as **stateless side/aux turns**:
    - Never match, reuse, or mutate a pooled `SessionPool` conversation (`sentMessageCount`/`lastReply`).
    - Never attach `M365_NATIVE_MCP_AGENT_ID` (prevents 120 s parked-call hangs when OMP discards tool calls on side-channel turns).

---

## 6. Implemented Fixes & Dev-Agent Verification (`sentinelMcpDevAgent`)

1. **Per-profile `M365_TRANSPORT=chathub` + Web-GUI declarative-agent params (`config/profiles.json`, `scripts/profiles.ts`, `packages/core/src/session.ts`)**:
   - `scripts/profiles.ts` uses `env.M365_TRANSPORT ||= "streamhub"` so per-profile `env` overrides work; `config/profiles.json` sets `"M365_TRANSPORT": "chathub"` on `ato` (the `M365_NATIVE_MCP_AGENT_ID` profile), while other profiles stay on `streamhub`.
   - Native-MCP sessions (`agentId && allowAgentOnStreamHub`) send Web-GUI declarative-agent params (`gptId=<agentId>@MOS3`, `agent=Agent`, `ACTION_ALLOWED_MESSAGE_TYPES`, `clientOverrides: { capabilities: [] }`, `plugins` omitted).
   - If `M365_TRANSPORT=streamhub` is ever used on a native-MCP profile, `handler.ts` opens a fresh `turn=0` conversation on follow-up user turns (`session.turnCount > 0`) since StreamHub drops `api_tool_call_tool` on `turn >= 1`.
2. **Ephemeral side-channel isolation (`packages/proxy-lib/src/handler.ts`, `schemas.ts`)**:
   - `isEphemeralSideChannel()` detects `metadata.omp_request_class === "side"` and trailing `<composer-prediction>`, `<btw>`, or `Ephemeral side-channel turn; reuses current conversation context.` messages, routing them to an unpooled `createEphemeralConversation()` without `mcpAgentId`.
3. **Model-switch reset & intermediate prose (`packages/proxy-lib/src/handler.ts`, `mcp-bridge.ts`)**:
   - Native-MCP path resets `session.newConversation()` on `conv.servedModel !== requestedModel`.
   - `formatNativeMcpPrompt()` preserves intermediate assistant prose across multi-exchange rewind/replay slices while keeping single-exchange tool deltas concise.
4. **Build isolation (`scripts/da-app/build-remote-mcp-probe.mjs`)**:
   - Prod package builds write to `scripts/da-app/pkg-remote-mcp-prod/` instead of overwriting `pkg-remote-mcp/`.
5. **Live verification on `sentinelMcpDevAgent` (`:4241` via `wealth-tensor-dev.ravimakes.com/mcp`)**:
   - **Chathub default (`gpt-6.3-astra`)**: Turn 1 `read()` without `"sentinel mcp"` cue → `DEV_TOKEN_77441`; `<composer-prediction>` side-channel isolated cleanly; Turn 2 (`turn=1` same `cid`) `bash()` → `Darwin`; Turn 3 model switch (`gpt-6.3-astra` → `gpt-6.2-astra`) reset `cid` cleanly, called `read()` → `OTHER_991`, and recalled `DEV_TOKEN_77441`.
   - **Real `pi` on StreamHub (`M365_TRANSPORT=streamhub`)**: Turn 1 (`cid=ec1599d3`, `turn=0`) read `secret.txt` → `PI_SECRET_48291`; Turn 2 (`-c`, fresh `cid=be415abb`, `turn=0`) ran `uname -s` via `bash` → `Darwin`.
   - **Real `pi` on Chathub (`M365_TRANSPORT=chathub`)**: verified on single persistent `cid` across Turn 1 and Turn 2 (below).

---

## 7. Online Research: Official M365 `RemoteMCPServer` Manifest 2.4 Recommendations

From Microsoft Learn (`plugin-dynamic-tool-discovery`, `plugin-mcp-apps-troubleshooting`, `plugin-manifest-2.4`, updated Nov 2026):
- **Dynamic vs Pinned tool discovery**:
  - `functions: []` + `run_for_functions: ["*"]` (our current setup) triggers runtime RAI/XPIA validation on `tools/list` on every session and does NOT keep tool schemas baked into the agent manifest.
  - **Pinned tools (`functions[]` + `spec.mcp_tool_description.tools[]` + `run_for_functions`)** pre-declares tool names, schemas, and `states.reasoning` / `security_info` (`data_handling`) in the manifest so Microsoft's plugin selector and RAI checks run at publish time rather than per-session.
- **Official tool-selection levers**:
  - Descriptions beyond **1,024 characters** per tool/parameter are truncated/ignored by M365's router (coding harnesses like `omp`/`claude` often send >1 KB parameter/tool descriptions — trimming/summarizing long descriptions in `toMcpTools()` prevents silent cutoff).
  - Microsoft recommends phrasing tool/parameter descriptions as `"Use this function/parameter when..."` and giving clear differentiators when multiple tools exist.
  - Note: in our live Chathub tests (`gpt-6.3-astra`, `gpt-6.2-astra`), dynamic discovery still worked reliably on every turn (`turn=0,1`) once `gptId`, `agent=Agent`, and `EnableMcpServerWidgets` were sent.

---

## 8. Controlled StreamHub Protocol Sweep & Root-Cause Confirmation (2026-12-15)

To determine whether any StreamHub client wire change restores `RemoteMCPServer` tool binding on `turn >= 1`, we inspected Microsoft's live `copilot.cloud.microsoft` web client (Midgard bundles `index.c338e5cd.js`, `615153.4b82b1d5.chunk.js`, `744783.abf6ad08.chunk.js`, `681379.a2a8b413.chunk.js`, `168580.0451e645.chunk.js` and live feature flags in Orca browser) and ran sequential 2-turn controlled probes (`scripts/da-app/streamhub-multiturn-probe.mjs`) on `ato` against `sentinelMcpDevAgent` (`:4241`):

- **Microsoft's own 1P web UI routes `sentinelMcpDevAgent` over ChatHub, not StreamHub:** Despite both sentinel agents advertising `isStreamHubEligible: true` and `enableAgentFluxv4BasedOnEligibility: true`, live `window.__m365FeatureContextV1.flags` on `copilot.cloud.microsoft` have `enableFluxV4PubSubFor3P: false`, `enableFluxV4AgentStreamHub: false`, `enableFluxV4StreamHub: false`, and `enableFluxV4ForStarterUsers: false`. Sending a turn to `Sentinel MCP Dev` in Microsoft's own UI opened `wss://substrate.office.com/m365Copilot/Chathub/...` (`chatViaChathub`).
- **10/10 StreamHub client-wire variants passed Turn 0 and lost tools on Turn 1 (`turnCountServer=2`, `mcpMethods=[]`):**
  - `s1-astra`: baseline StreamHub (`Gpt_63_Astra_Reasoning`) — T0 PASS, T1 FAIL.
  - `s2-start-true`: `isStartOfSession: true` on Turn 1 — T0 PASS, T1 FAIL.
  - `s3-reuse-ws`: single persistent WebSocket & `stream` invocation, subscribe on Turn 0 only — T0 PASS, T1 FAIL.
  - `s4-no-disable-mem`: `temporaryChat: false` (no `disableMemory=1`) — T0 PASS, T1 FAIL.
  - `s5-skill-cid-query`: `ConversationId` in WS URL, `XRoutingParameterSessionKey=cid`, skill flags, `deepResearchModels@odata.type` — T0 PASS, T1 FAIL.
  - `s6-midgard-full`: all 23 Midgard `optionsSets` and 22 StreamHub `variants` + `experienceType: "Default"` — T0 PASS, T1 FAIL.
  - `s7-continue-action`: `ConversationAction=Create` (T0) + `conversationAction: "Continue"` (T1) — T0 PASS, T1 FAIL.
  - `s8b-omit-gpts-t1`: omit `gpts` on Turn 1 while keeping `threadLevelGptId` — T0 PASS, T1 FAIL.
  - `s10-magic`: `tone: "Magic"` — T0 PASS (`server/discover`, `tools/list`, `tools/call` → `SENTINEL-X-ZQ`), T1 FAIL (`mcpMethods=[]`, *"tool isn't currently available to me"*).
  - `s11-continue-reuse`: persistent WS + subscribe once on T0 + `conversationAction: "Continue"` on T1 — T0 PASS, T1 FAIL.
  - `s12-plugin-with-gpt`: `enablePluginsWithGpt: true, plugins: []` — T0 PASS, T1 FAIL.
- **Why the `!managed` StreamHub workaround in `handler.ts` didn't cover `managed` threads:** `handler.ts` rotates `session.newConversation()` on `turnCount > 0` only when `!managed`, whereas multi-profile gateway workers receive `managedThread` (`managed=true`, pinned to one upstream `conversationId`) and also enforce `M365_TRANSPORT="streamhub"` in `packages/proxy/lib/managed-runtime.ts:110`. On `config/profiles.json`, `ato` explicitly sets `M365_TRANSPORT: "chathub"` + `M365_NATIVE_MCP_AGENT_ID`, while `scripts/profiles.ts:550` defaults other workers to `M365_TRANSPORT ||= "streamhub"`.


## 2026-12-20 — Copilot-chat tool cap, FluxV4 variants, Opus 4.8 re-test

**Per-turn tool-call cap (Copilot chat → McpToolBridge).** In ato `debug.log`, conversation `f8f8005f-c1c0-4814-90b0-01e40ceeabaa`, turns 0, 1 and 2 each logged exactly **20** `tools/call parked` events. The 21st call in each turn never reached the proxy, and the client reported "completed without producing a correlated result". The cut-off was the same with fast and slow calls, so it is a count cap on the M365 side, not a timeout. Calls the client rejects for malformed arguments are not counted.

**Probe additions (`scripts/da-app/streamhub-multiturn-probe.mjs`):** `--harness` (Copilot Harness agent + `date +%s` prompts), `--opus48` (`Claude_Opus` + `OfficeWebIncludedCopilot`/`Starter`), `--tone/--scenario/--license`, `--xvariants=a,b`, `--vslice=a-b` (s1 + slice of s6's extra variants), ablation arms `a1-s1+variants`, `a2-s1+options`, `a3-s1+variants+options`, `a4-s1+flags`, and `--wrongtool` (name-one-tool prompts). The signal is `mcp-http-tool-executor` in a turn's `contentOrigins`.

**Gpt_63_Astra_Reasoning (included scenario), StreamHub T1:** s6-midgard-full kept tools 4/4 and s1-astra 0/4. Ablations: the variants list alone was enough, while optionsSets and the routing/skill flags were not. Single variants that each kept tools: `feature.enableFluxV4`, `feature.enableFluxV4Auto`, `feature.fluxv3orleans` (1 run each). `session.ts` now appends `M365_STREAMHUB_EXTRA_VARIANTS` (default `feature.enableFluxV4`) via `streamHubVariants()`.

**Claude_Opus included (self-identified as Opus 4.8):** StreamHub T1 lost tools in base 0/3, FluxV4 0/3 and all-three 0/3 runs; Chathub kept them 2/2. **FluxV4 does not fix Opus 4.8.** Wrong-tool test: on StreamHub T1, Opus **claimed** it had used grep and reported "no content/no matches" with no tool executed, in 6/6 runs across base, FluxV4 and all-three. On Chathub, real calls were made and the failure was reported honestly (2/2). Opus stays on Chathub.

**Opus 4.8 included, StreamHub ablation/bisection (T0/T1 tool executed, 1 run each unless repeated):**

| Arm | Variant | T0/T1 |
|---|---|---|
| s6-full |  | [True, False] |
| s6-full |  | [True, False] |
| a1-s1+variants |  | [True, False] |
| a2-s1+options |  | [True, False] |
| a3-s1+variants+options |  | [True, False] |
| a4-s1+flags |  | [True, False] |
| v-0-1 | streamhub11 | [True, False] |
| v-1-2 | feature.enablestreamhubstop | [True, False] |
| v-2-3 | feature.TextBasedSubscription | [True, False] |
| v-3-4 | feature.UseChatStream | [True, False] |
| v-4-5 | feature.enablesubscribe | [True, False] |
| v-5-6 | feature.ForcePubSubStream | [True, False] |
| v-6-7 | feature.EnablePubSub | [True, False] |
| v-7-8 | feature.EnableAuthErrorMessage | [True, False] |
| v-8-9 | feature.EnableCIQDesktopDisplay | [True, False] |
| v-9-10 | feature.enableescapehatchfluxv4 | [True, False] |
| v-10-11 | feature.EnableFluxV4CopilotActivityNotifications | [True, False] |
| v-11-12 | feature.EnableTurnStateResolver | [True, False] |
| v-12-13 | feature.IsStoringUserMessageAtTurnBeginEnabled | [True, False] |
| v-13-14 | feature.IsReconnectReplayEnabled | [True, False] |
| v-14-15 | feature.enableFluxV4Auto | [True, False] |
| v-15-16 | feature.enableFluxV4DeepWork | [True, False] |
| v-16-17 | feature.includeExternal | [True, False] |
| v-17-18 | feature.EnableCotReasoningIdRehydrationKey | [True, False] |
| v-18-19 | feature.enableFluxV4 | [True, False] |
| v-19-20 | feature.fluxv3orleans | [True, False] |
| v-20-21 | feature.EnableHelixForWork | [True, False] |
| v-21-22 | feature.forcepubsubrelaxed | [True, False] |


**Astra conditions (clarification).** Every Astra result above used the tone `Gpt_63_Astra_Reasoning` with `OfficeWebIncludedCopilot`/`Starter`, `temporaryChat=true`, and the Copilot Harness agent. StreamHub arms were sent over StreamHub and `chathub-ctrl` over Chathub. Re-check: included + FluxV4 kept tools on T1 2/2 runs, included base 0/1. On the included scenario the model does not disclose its identity on either transport, so the backing model is unknown and may be a GPT-5-family fallback. On `OfficeWebPaidCopilot`/`Premium`, Astra returns "This model requires AI credits" (ato has `allowCredits: false`), so paid Astra cannot be tested on this account. The FluxV4 effect is therefore shown only for included-scenario Astra, not for Opus 4.8 (0/28 arms).


**Turn budget (F58 bucket: ~100 turns, refill ~1.6/min, ~1 h hold).** Every probe run is a fresh conversation with 2 M365 turns. Today's StreamHub/Chathub probes sent 216 turns over 108 fresh conversations, mostly between 16:00 and 17:40Z (76/62/53/31 turns per 30 min). The probe called `awaitTurnBudget` but never logged a `[session] Chat turn` line, so its turns were invisible to the proxy and to later probe runs. Logs alone put the bucket at ~100. Replaying logs plus probes puts the low point at ~36 (17:40Z), above the 20-turn reserve, and no `PerUserThrottled` occurred. Fix: the probe now appends `Chat turn` lines to `~/.config/opencode-m365/debug-probe.log`, which `turn-budget.ts` scans, and today's 216 probe turns were backfilled.

**Implication for the turn-1 workarounds.** Under F58 the bucket charges per turn, mid-thread or fresh, so rotating to a new conversation per user turn (Option B) costs the same 1 turn as continuing. Tool calls inside a turn are MCP callbacks, not M365 turns, so the 20-call cap per Copilot turn does not draw on the bucket. The open risk is the separate fresh-thread signal (F13/F40: ~190 fresh threads in a day once coincided with `PerUserThrottled`). Option B adds one fresh thread per user turn, so a long session approaches that, while the per-turn cost is unchanged. Refresh arms on Opus 4.8 (partial before the kernel died): s1 and s2-start-true (isStartOfSession=true on T1) still lost tools on T1. `throttling` reported only the per-conversation 600-message cap, with no `metering` on the included scenario.


**Measured, not estimated (2026-12-20, `scripts/throttle-streamhub.mjs`, testuser10006).** Setup: StreamHub, `Claude_Opus` on `OfficeWebIncludedCopilot`/`Starter` (Opus 4.8), agent-less, a fresh conversation per turn, sequential with no client gating, ~5.6 s per turn (~10.6 turns/min). Result: **118 OK turns, then `PerUserThrottled`** on #119 at 18:54:56Z, 11.1 min after the first turn at 18:43:52Z. The F58 model (C=100, r=1.6/min) predicts depletion at 100/(10.6-1.6) ~ 11.1 min, i.e. ~118 turns; it matched to within one turn. Solving 118 = C + 1.6 x 11.07 gives C ~ 100. The probe records the recovery time (one turn every 3 min, up to 120 min) in `2026-12-20T18-43-52-610Z.jsonl`. The raw data is in that file; the turns are also logged as `Chat turn` lines in testuser10006/debug.log. Caveat: one run, one rate, so C and r can't be separated, but the onset is consistent with the F58 fit.
