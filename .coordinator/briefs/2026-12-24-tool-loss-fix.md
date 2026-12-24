m365-coordinator: tool-loss fix (re msg_7a28483ff6c7)

1. Proactive discovery wording: built, unit-tested, NOT live-checked yet
- Worktree ../m365-wt-discovery, branch fix/native-first-turn-discovery (off staging 547e8ac), commit c1d963b. Not merged, not pushed; running proxy not rebuilt or restarted.
- packages/proxy-lib/src/mcp-prompt.ts NATIVE_MCP_FIRST_TURN_TEMPLATE (sent on every turn=0 / isFirst native turn, whatever opened the conversation: first message, restart, resolve miss, burst; and repeated before the latest user message when the fresh thread carries history):
  old: "The tools for this request are available as {tools}, and a call returns the tool's real result."
  new: "In a new conversation these tools load through tool discovery (api_tool_search_tools), so the first step is a tool discovery call before any other tool call; after it, the tools it lists are available as {tools}, and a call returns the tool's real result."
  It names the discovery tool as it appeared in this thread's own fresh-conversation turn. Stays inside the existing disengage guard (no imperative opener, no must/only/never/always, no upper-case words).
- New test "puts tool discovery ahead of the direct tool names". pnpm build OK; vitest mcp-prompt.test.ts + native-mcp.test.ts + mcp-server: 3 files, 54 tests pass.
- Live check not run: a native-MCP turn needs M365 to call back /mcp on the running gateway/worker (:4141 behind the public URL). A side instance on another port gets no callbacks, so a meaningful live check needs the running proxy rebuilt and restarted from this branch. That step is not approved. Proposed live check after approval: rebuild + restart, then 3-4 fresh native conversations on claude-auto (StreamHub, not metered) asking for one read; pass = tools/list logged for each new cid before the first tools/call, and no "NO CONTENT AVAILABLE".
- Option A dropped as directed.

2. Option C (resolve) questions, read-only
a. 06:16:52Z conv 8f5eb7c095994af5 (top coordinator OMP session ~/.omp/agent/sessions/-projects/2026-12-23T20-26-33-495Z_01a2a495-....jsonl)
   - The reply "I couldn't finish this..." was produced (debug.log line 264692, 06:13:54.940Z) and OMP persisted it (session entry b26f5a94, 06:13:54.694Z, stopReason stop).
   - The 06:16:52Z request had 534 messages ending in roles "...uu": the reply was NOT in it, and a user message followed the previous user message directly. So it is not a retry of the same turn: OMP sent the history WITHOUT its last assistant reply, plus a new user message.
   - The session file has no user-message entry between 06:14:01 and the next assistant toolUse at 06:17:17 (parent = model_usage 33172a60), so the new user text was injected rather than typed and persisted (candidates: an orchestration/steering notification; the composer prediction for that moment was "go ahead and delete the worktree and start fresh research", 06:13:56Z, which went to aux correctly).
   - Unconfirmed: why OMP dropped the assistant reply from the request (no error, abort or empty response recorded; stopReason stop). Next read-only step: look in OMP's request building for dropping a final text-only assistant turn when a steering/queued message is injected.
b. 06:18:47Z conv -624292165, single "say ok"
   - Not a harness side request. It is the runtime-research agent's gateway curl probe (session ~/.omp/agent/sessions/-orca-workspaces-product-os-runtime-research/2026-12-24T06-17-53-397Z_01a2a6b2-....jsonl, lines ~45-47: curl to 8321 /chat/completions then /responses with model claude-auto, content "say ok"). Two identical stateless requests: the second can't continue the first, so a fresh conversation is correct. No aux rule needed. Tool-less, so not affected by tool loss.
   - Implication for C: the equal-count case seen here is (a) a dropped reply plus a new message, and (b) stateless probes. Neither is a plain identical retry, so C as proposed (treat identical re-send as a retry) would not have matched (a) and would wrongly merge (b)-style probes. Recommend not doing C; with 1 in place a fresh conversation is harmless.

Waiting for approval to rebuild/restart from fix/native-first-turn-discovery for the live check.
