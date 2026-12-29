# Native tool calling through Excel's agent (`excel` backend)

Excel's Copilot agent can call a client's own tools. The client lists them in the turn's signal, the agent
asks the client to run each call over the same AugLoop connection, and the model answers with the results.
Nothing else is needed: no declarative agent, no `/mcp` endpoint, no public tunnel, no admin install.

> **Status (2026-12-29):** built, off by default. With `M365_EXCEL_NATIVE_TOOLS=1` a tool request on a
> Claude-family `(excel)` model (`auto`, `claude-sonnet-5.5`, `claude-opus-5.5`, `claude-opus-5`) takes this
> path; the GPT entries and every `(word)` model keep the prompt route (fenced blocks). Verified through pi
> (docs/hypotheses.md §87 F269–F271). Word's agent reads no such list (§87 F267).

## Turning it on

```sh
M365_EXCEL_NATIVE_TOOLS=1 m365-proxy
```

`M365_BACKENDS` must include `excel` for the `(excel)` models to be listed. In `/v1/models` each Office
entry has a `name` for a harness's model picker, `Sonnet 5.5 · Excel · native tools` or `GPT-5.6 · Excel`
(`· Copilot credits` for the credit-billed ones), and `x_m365_native_tools` says whether its tool requests
take this path.

Then point the harness at an `(excel)` model, for example `claude-sonnet-5.5(excel)`. Nothing else is needed:
no agent ID, no key file, no tunnel. With `M365_PROFILES=1`, `<profile>/claude-sonnet-5.5(excel)` runs on that
profile's account, and each profile's Excel allowances are counted apart.

### Which models

| model | route with the setting on | why |
|---|---|---|
| `auto(excel)`, `claude-sonnet-5.5(excel)`, `claude-opus-5.5(excel)`, `claude-opus-5(excel)` | native | called the harness's tools and fixed the test: pi 9 of 9, omp 2 of 2, Claude Code 2 of 2 (on accounts that serve the model) |
| `gpt-5.5(excel)`, `gpt-5.6(excel)`, `gpt-6.1-sol(excel)`, `gpt-6.2-sol(excel)` | prompt | with a harness's system prompt they called none of the listed tools (0 of 24), and said they can't reach the user's machine |
| every `(word)` model | prompt | Word's agent reads no tool list |

Opus isn't served to an account whose Office-agent permissions have `isAnthropicDataRetentionAvailable: false`
(one of 15 accounts tried): every Opus turn there failed with `AgentDisengaged`. The proxy reads the flag and
answers such a request with a 403 `model_not_served` without a turn; with profiles on, the conversation moves
to another profile (hypotheses §87 F272).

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
  Note over C,A: often one call at a time; sometimes two or three at once (the proxy hands them to the client in turn)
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

## How the proxy builds the turn

- The request's tools go in the list above, as MCP tools.
- The prompt is the conversation first, then one sentence saying the task's files are on the user's machine
  and the listed tools reach them, then the harness's system prompt as context. Put first, the system prompt
  read as an instruction to work in the agent's own workspace, and no tool was called.
- Each call is held on the native path's bridge (`McpToolBridge`), returned to the client as `tool_calls`, and
  answered with the next request's `role: tool` result, as on the `chat` backend's native path.
- No call limit and no rollover: one turn ran 200 calls (§87 F269).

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
  The proxy doesn't work around it: a harness that backgrounds long commands (omp) answers in time.
- **No call cap.** One turn made 200 sequential calls.
- **Excel only.** Word's agent ignored the same list under `appMetadata.excel` and `appMetadata.word`.
- **Calls in turn.** Most calls come after the answer to the one before. In every omp and Claude Code run the agent also sent
  two or three at once (two `read`s; an `edit` and the test run); the proxy holds both and returns them to the client one
  response at a time, in the order they came.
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

Probe: `.probe-runtime/office-client-tools-probe.mjs` (git-ignored, one turn per variant).
