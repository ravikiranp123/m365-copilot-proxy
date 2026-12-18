# Native tools architecture (how omp tools reach a model through M365)

> Canonical reference so this never has to be re-explained. If you change the
> wiring, update this file.

## The one-channel rule

There is **exactly one path** from the model to a tool. A model served by the
M365 Copilot backend has **no built-in shell/file tools of its own** and no
out-of-band channel. Every `read` / `bash` / `grep` call the model makes is
routed through the **Sentinel MCP bridge**. There is no "direct omp tool" path
that bypasses the bridge — if the bridge is unreachable, the model has no tools,
full stop.

## The chain, end to end

```
  omp (the harness / client)
    |  owns the real tools: read, bash, edit, grep, task, ...
    |  sends them on each request as OpenAI-style `tools: [...]`
    v
  m365-copilot-proxy  (OpenAI-compatible HTTP in front of M365)
    |  registerTools(cid, body.tools)  -- records this turn's tool list
    |  exposes them over an MCP server endpoint: POST /mcp
    v
  Cloudflare tunnel   (wealth-tensor-dev.ravimakes.com/mcp -> local :4241/mcp)
    |  gives M365 a public HTTPS URL to reach the proxy's /mcp
    v
  M365 Copilot backend  (the actual model: Opus/Sonnet/GPT-6 via tone+scenario)
    |  a *declarative agent* is registered pointing at that /mcp URL
    |  (dev: sentinelMcpDevAgent, T_07fe4f66-...; the agent is what makes
    |   the model "native-tool" capable)
    |  surfaces those MCP tools to the model via DYNAMIC TOOL DISCOVERY:
    |     api_tool_search_tools  -> find/resolve tools at runtime
    |     api_tool_call_tool     -> invoke a resolved tool (dispatch)
    v
  model emits a tool call
    -> M365 dispatches it back down /mcp -> proxy -> omp runs it
    -> result flows back up the same chain
```

The tools appear to the model under a prefix depending on which MCP service is
bound: **`sentinelmcp_*`** (prod) or **`sentinelmcpdev_*`** (dev). Same bridge,
two registrations. omp logs the call under its own canonical name (`bash`,
`read`), which is why a transcript shows `bash` even though the model invoked
`sentinelmcpdev_bash` through discovery — the log name is the *resolved omp
tool*, not the *wire surface the model used*.

## Two surfaces, not two channels

M365's dynamic discovery presents the single bridged tool set to the model in
two steps:

1. **Discovery / dispatch wrapper** — `api_tool_search_tools` (search) then
   `api_tool_call_tool` (invoke). This is the industry "tool search" / progressive
   tool-discovery pattern (LiteLLM `mcp_tool_search`, OpenAI `tool_search`,
   MS Learn "Dynamic tool discovery for MCP plugins"). It hides the full tool
   list to save context tokens.
2. **Directly-named tools** — once discovered, the resolved `sentinelmcp*_<tool>`
   handles can be called by name.

Both are the same bridge. The wrapper is an indirection *on top of* it.

## The turn-2 failure (what this whole investigation is about)

On a **continued turn** (turn 2+ of a resumed conversation), `api_tool_call_tool`
returns `NO CONTENT AVAILABLE`: the tool handles resolved on turn 1 have gone
stale, and the dispatch hits nothing. The underlying tools are still live — the
model must **re-run `api_tool_search_tools` (re-discover) before dispatching
again** to get them back.

Observed, same-bridge, both models (measured by real turn-2 `toolCall` count in
the omp session jsonl, not reply prose):
- **Claude** re-discovers and retries -> recovers ~1/2-2/3 of the time.
- **GPT-6 Sol** treats the empty dispatch as "I have no tools," does not
  re-discover, gives up: **0/12 across every system-prompt directive** (baseline,
  harness-framing, turn-2 reminder, both). Not promptable.

This same failure is visible to *any* caller of the wrapper, including other
agents in this project: "the tool handle expired, search again then call it."

## Levers (where each axis is set)

- **transport** `M365_TRANSPORT` = chathub | streamhub (also per-request suffix)
- **scenario** `M365_SCENARIO` = OfficeWebIncludedCopilot (free, older models) |
  OfficeWebPaidCopilot (newest, quota) | OfficeWeb... (also per-request suffix)
- **native agent** = the declarative agent registration pointing at /mcp; only
  works where an agent is installed (install needs tenant permission; e.g. not
  available on h2564)
- **discovery mode** = dynamic (current; the wrapper) vs static (tools listed
  up front). Prime suspect for the turn-2 fix, BUT a static list was reportedly
  tried before and did not fix it — needs re-confirmation + more research.

## Default that works today

`claude-*-streamhub-native-included` — real Claude (Opus 4.8 / Sonnet 4.6),
unmetered (survives paid-quota exhaustion), native MCP tools, and Claude
recovers from the turn-2 wrapper hiccup where GPT cannot. It is a *mitigation*
of an unreliable discovery path, not a fix.
