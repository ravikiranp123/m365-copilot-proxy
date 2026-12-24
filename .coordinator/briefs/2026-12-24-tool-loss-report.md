m365-coordinator: tool loss (read-only investigation; nothing committed, rebuilt or restarted)

Root cause (two layers)
1. Why a fresh upstream conversation appears: SessionPool.resolve treats a request as a continuation only when it carries MORE messages than were sent and messages[sentMessageCount] echoes the last reply. A client that re-sends the identical history (retry after a failed/empty turn, or an OMP aux/side request repeating the same opener) has requestMessages == sentMessageCount, so nothing is echoed and the proxy opens a fresh M365 conversation. Restart is a third path (pool is in memory).
2. Why tools are lost on that fresh conversation: on turn 0 M365 loads the MCP tools lazily, only after its own discovery step (server/discover -> tools/list). Our turn-0 sentence (packages/proxy-lib/src/mcp-prompt.ts, NATIVE_MCP_FIRST_TURN_TEMPLATE) names every tool as workspace_<name> and says a call returns the real result, which invites a direct call before discovery. When the model does that, M365 has no loaded tool, answers itself ("NO CONTENT AVAILABLE" / tool not found) and nothing reaches /mcp. A discovery call in the same turn, or the next turn, then works.

Evidence
- ~/.config/opencode-m365/debug.log (new resolve debug lines, running build):
  - line 264722-264723, 2026-12-24T06:16:52.808Z: conv 8f5eb7c095994af5 rejected cid=3a5f55ff... activeRequests=0 sentMessageCount=534 requestMessages=534 lastReply=mismatch echoedHead="" -> identical re-send after the reply "I couldn't finish this. Every tool call in this thread came..."; fresh conversation; first tools/list for the new cid only at 06:17:16 (line 264753).
  - line 267358-267359, 06:18:47.341Z: conv -624292165 rejected cid=38a02213... sentMessageCount=1 requestMessages=1 roles=u -> same pattern on a one-message (aux-style) request.
  - 06:17:53.639-.722Z (lines 264789-265055): 8 New conversation in 83 ms, then 06:20:52 (lines 267616-267719) 11 more: burst of turn-0 conversations, only some followed by tools/list.
  - 05:53:32Z / 05:53:35Z (lines 262979, 262986): tools/list cid=a5558068... and 82a00455... returned tools=0: discovery reached the bridge but the cid had no catalog. Separate failure mode, not yet explained.
  - Earlier five subagent sessions (22c470d1, 53d584ad, 020c13e3, dd8a590c, 01f0f30c) answered "NO CONTENT AVAILABLE" on turn 0 with no tools/list or tools/call (analysis quoted in the log ~05:55:50Z).
- Live reproduction in this coordinator thread (2026-12-24, this turn): the first direct workspace_bash call returned "Could not find tool... Loaded tools are: (empty)"; after one tool-search (discovery) call in the same turn, every workspace_* call worked. n=1, but it is exactly the reported shape.
- docs/research/coordinator-runtime/work/tool-loss.md does not exist yet in the runtime-research worktree, so no cases from that run were used.

Proposed fix (worktree off staging, after approval)
A. Detect and retry (most reliable, does not depend on the model): the bridge already logs tools/list per cid (mcp-server/handler.ts onEvent). In the native-run path, mark a turn "undiscovered" when it is turn 0 of its cid, no tools/list arrived for that cid, the request has tools, and the reply is the NO CONTENT AVAILABLE / tool-not-found shape or holds no call. Re-send once in the SAME M365 conversation (turn 1 is observed to work), with the continuation sentence; do not show the first reply to the client. Counts one upstream turn; once per request.
B. Turn-0 wording: change NATIVE_MCP_FIRST_TURN_TEMPLATE so it states the tools are reached through the workspace tool search first, instead of inviting a direct call. Soft, no imperatives (disengage guard test still applies). Needs a small live A/B before it becomes the default (spends M365 turns: approval).
C. Fewer fresh conversations: in SessionPool.resolve, treat an identical re-send (requestMessages == sentMessageCount, same last user message, conversation idle) as a retry in the same conversation instead of forking. Reduces trigger 1 for retries and aux repeats; restart still forks.

Tests that reproduce it (unit, no network)
- handler test with a scripted native session: turn 0 emits no tools/list event and replies "NO CONTENT AVAILABLE"; expect exactly one re-send in the same cid with the continuation sentence, and the client receives only the second reply. Negative case: tools/list seen -> no re-send.
- SessionPool test: send a request, record the reply, re-send the identical messages -> same cid (today: new cid, which is the failing assertion). Plus text turn, aux request, next turn stays on the original cid.

Unconfirmed
- Why M365 sometimes discovers on turn 0 and sometimes not (model choice vs. load/burst on one tool profile). The 7-in-70ms burst correlation is plausible but not proven.
- tools/list tools=0 at 05:53Z (catalog missing for the cid).
- Whether turn-0 wording alone (B) fixes it; needs a live A/B.

Recommendation: A + C first (deterministic, unit-testable), B as a follow-up experiment. Waiting for approval.
