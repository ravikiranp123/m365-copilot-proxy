# Native tool calling through Excel's agent (`excel` backend)

Excel's Copilot agent can call a client's own tools. The client lists them in the turn's signal, the agent
asks the client to run each call over the same AugLoop connection, and the model answers with the results.
Nothing else is needed: no declarative agent, no `/mcp` endpoint, no public tunnel, no admin install.

> **Status (2026-12-29):** measured with a probe (docs/hypotheses.md §87 F266), not built into the proxy. The
> `excel` backend still sends an empty tool list and drives tools by prompt (fenced blocks). Word's agent reads
> no such list (§87 F267).

## How it works

The list is the one Excel's pane sends for Microsoft's Finance Agent add-in:
`appMetadata.excel.financeAgentClientTools.tools`. The agent treats every entry as a tool of that add-in.

```mermaid
sequenceDiagram
  participant C as Client (proxy)
  participant A as Excel's agent (AugLoop OfficeAgent workflow)
  C->>A: OfficeAgentSignal + appMetadata.excel.financeAgentClientTools.tools
  A->>C: InvokeFunction excel.executeScript (describes the workbook, as on every turn)
  C->>A: the empty workbook
  A->>C: InvokeFunction finance_agent_client.write_file {"path":"notes.txt","content":"alpha"}
  C->>A: ExecutionCorrelatedClientResponse: CallToolResult
  A->>C: InvokeFunction finance_agent_client.read_file {"path":"notes.txt"}
  C->>A: CallToolResult
  Note over C,A: one call at a time, each after the answer to the one before
  A->>C: the reply (OfficeAgentAnnotation, messageType Chat)
```

### The tool list

Each tool goes as `{name, description, inputSchema}`, the shape of an MCP `tools/list` entry:

```jsonc
"appMetadata": { "excel": {
  "installedAddIns": [], "registeredFormulas": [], "changeHistoryEnabled": true,
  "skillsMenuLabel": "Manage plugins & skills",
  "financeAgentClientTools": { "tools": [
    { "name": "read_file", "description": "Read a file of the project.",
      "inputSchema": { "type": "object", "properties": { "path": { "type": "string" } }, "required": ["path"] } }
  ] }
} }
```

- `{name, description, parameters}` works too.
- The OpenAI shape (`{type: "function", function: {...}}`) is not read: the agent asks
  `finance_agent_client.discover_capabilities` and calls nothing.
- With no `appMetadata` at all, the agent asks `finance_agent_client.discover_capabilities`; answering it with
  `{"tools": [...]}` in the same shape offers those tools as well.

### A call and its answer

A call is an `OfficeAgentInvokeFunctionAnnotation`:

```jsonc
{ "namespace": "finance_agent_client", "functionName": "read_file",
  "argumentsJson": "{\"path\":\"notes.txt\"}", "timeoutMs": 60000,
  "invokeMetadata": { "conversationId": "...", "requestId": "..." }, "workflowExecutionCorrelation": { ... } }
```

The client answers it as it answers `excel.executeScript` (API doc §15), with one item of
`contentType: "application/json"` whose content is an MCP `CallToolResult`:

```json
{ "content": [{ "type": "text", "text": "alpha" }], "isError": false }
```

| answer | what the model saw |
|---|---|
| `CallToolResult`, `application/json` | the text, exactly |
| plain text (`text/plain`) | "an internal error" |
| `{"result": ...}`, a JSON string, `{"output": ..., "success": true}` | `{}` |

## What was measured

The six-step task of the native-tools check (write, read, edit, list, grep, `wc -c`), with six tools listed and
run for real in a temporary directory, one turn each:

| account | model | calls | reply |
|---|---|---|---|
| premium | `auto(excel)` | all 6, in order | right |
| premium | `gpt-5.6(excel)` | all 6, in order | right |
| premium | `claude-sonnet-5.5(excel)` | all 6, in order | right |
| premium | `claude-opus-5.5(excel)` | all 6, in order | right |
| non-premium | `auto(excel)` | all 6, in order | right |
| non-premium | `claude-sonnet-5.5(excel)` | all 6, in order | right |

A turn took 29 to 51 s. The non-premium account is one whose Chat route refuses every Claude model, so this is
its only native-tool route to Sonnet 5.5.

## Limits

- **60 s a call.** Every call carries `timeoutMs: 60000`. An answer sent after 90 s reached the model as an
  error; a timeout in the tool's definition (`timeoutMs`, `timeout`, `annotations.timeoutMs`) changed nothing.
  A client tool that can take longer needs to answer within the minute (for example "still running", with a
  second tool that fetches the result).
- **Excel only.** Word's agent ignored the same list under `appMetadata.excel` and `appMetadata.word`.
- **One call at a time.** Each call comes after the answer to the one before; there are no parallel calls.
- **Each answered turn counts once** on the model's Excel allowance (API doc §15), however many calls it makes.

## Reasoning effort

The request's `reasoning_effort` applies here as on any `(excel)` turn: it goes as the AppContext's
`reasoningEffort` (`none`, `low`, `medium`, `high`, `xhigh`, `max`; `minimal` as `low`, `ultra` as `max`). The
GPT-6.2 Sol, GPT-6.1 Sol and GPT-5.5 entries fail at `none`, so the proxy sends it as `low` for them
(`minEffort`), and a level that an entry's turn failed with is left out of its turns for an hour (API doc §15).
Whether the level changes how the model uses the client's tools hasn't been measured.

## Do we need MCP?

**No MCP server and no MCP transport.** The calls travel over the AugLoop WebSocket the `excel` backend already
holds; the client is the one running the tools. What is borrowed from MCP is only the *format*: tool
definitions in the `tools/list` shape and results as `CallToolResult`. That is a JSON shape the proxy builds,
not a server to host or a URL Microsoft must reach.

MCP is only needed for the `chat` backend's native path ([native-mcp.md](native-mcp.md)), where Microsoft's
cloud calls the proxy's `/mcp` endpoint, and possibly for a Word plugin route (hypotheses §87 H87a).

## Building it into the proxy (not done)

1. For an `(excel)` model with tools, send them in `financeAgentClientTools.tools` in the MCP shape, and drop the
   fenced-tool framing for that request.
2. When a `finance_agent_client.<tool>` call arrives, hold the AugLoop turn, return a `tool_calls` reply to the
   client, and answer the held call with the `role: tool` result of the next request, as the native MCP path
   parks a call on its bridge (`McpToolBridge`).
3. Answer within 60 s, or with a "still running" result and a follow-up tool.
4. Verify in pi with a real harness: the probe answered every call in-process, without a harness's latency
   (§87 H87b).

Probe: `.probe-runtime/office-client-tools-probe.mjs` (git-ignored, one turn per variant).
