m365-coordinator: tool loss, live results (re msg_47dbda1ee556, msg_7512512ee763)

Summary: the discovery fix and the instrumentation are built and unit-tested, and :4241 runs them. The live check passed 9/9, but the old wording also passed 6/6 on the same dev setup, so this check did not reproduce the bug and does not prove the fix. Do not merge on this evidence alone.

Branch fix/native-first-turn-discovery (worktree ../m365-wt-discovery, off staging; not merged or pushed)
- c1d963b: turn-0 sentence puts tool discovery first.
- cefd92d: instrumentation (below). Option A and option C (regenerate) dropped as directed; no regenerate code on the branch.
- Checks after the last edit: pnpm build OK; type errors in core/proxy-lib identical to staging (all pre-existing); full unit suite 2013 pass, 6 skipped, 0 fail.

Instrumentation (cefd92d)
- Per conversation: `New conversation <fp>, N active (<reason>, M messages)`, where reason is first-message / history-without-pool (restart or evicted pool) / resolve-miss. On a miss, one line per passed-over conversation: reason=busy|not-longer|reply-mismatch, sentHistory=same|changed, storedTail / requestTailAtSent / requestTail (role + 6-hex hash of the last 3 messages), requestRolesTail.
- Per native turn: `native turn start cid turn isFirst fresh=<reason> discoverySentence=injected|no tools sending=x/y` and `native turn end cid outcome tools/list=N tools/call=N m365ToolFrames=N completedCalls replyChars tools=<tools-used|no-tool-activity|calls-never-reached-mcp|tools-missing-reply>`. m365ToolFrames counts M365's Action3P frames (its record of the model invoking a tool), so a call that never reached /mcp shows as frames > calls.
- Per /mcp request: `/mcp cid methods=<JSON-RPC methods> status=N SSE open` then `SSE closed after N ms` or `SSE cancelled by the caller ...`; `tools/list ... (no catalog registered for this cid)`; and `/mcp callback rejected before the tools handler: <why>` for key/path rejections.
- Tests: resolve-trace.test.ts (signatures, fresh reasons, rejection line showing a dropped reply, outcome classification, resolve reasons on a real SessionPool), tool-frames.test.ts, mcp-server/handler.test.ts (method parsing, per-cid traffic counts, catalog-less cid).

Live check, :4241, claude-auto (StreamHub, dev agent T_dc70..., one account, 2 tools: read, bash). Each case: one read of a fixture file, then a text answer.
With the fix (log: production debug.log, see note 1):
| cid | case | start | end |
|---|---|---|---|
| 2761cbc2 | seq | first-message | list=1 call=1 frames=1 tools-used |
| 19d4ce61 | seq | first-message | same |
| 6c91a390 | seq | first-message | same |
| 8d87957c | carries history | history-without-pool | same |
| bbe2f5d3, 7afb73bf, 16c8c558, ee166972, b1ed3f8d | burst of 5 within 70 ms (07:22:17.354-.424Z) | first-message | same, each |
All 9: tools/list before the first tools/call for the cid; 0 "NO CONTENT AVAILABLE" / "Loaded tools are"; 0 rejected callbacks; no SSE cancelled.
Baseline, old wording, same setup (log /tmp/m365-dev-home/.config/opencode-m365/debug.log):
- burst of 5 at 07:23:49.585-.605Z (58b2470d, fa4f4352, a586bea2, cf4e330e, 1cf8c573) and history case c2b2442b: all 6 tools/list then tools/call, tools-used. (The start line says discoverySentence=injected there too; it means the turn-0 sentence was sent, which was the old one.)
Conclusion: on a 2-tool, short-prompt, single-account dev setup the bug does not occur with either wording. The production failures had 14 OMP tools, ~150k-token histories, the production agent and several accounts; one of those is the missing condition.

Dropped reply at 06:16:52Z (item 4)
- Cause: OMP, not the proxy. ~/.omp/logs/omp.2026-12-24.65978.log line 471 (06:16:52.665Z): `agent.continue scheduled` source=manual-continue. My alignment of the session file against the proxy's role sequence: the request left out the trailing text-only assistant replies of the session: b26f5a94 (06:13:54Z), b1087a31 (05:57:02Z), 5301dadc (05:58:47Z) and 659ca7ba (05:55:42Z). The proxy sent the 534 messages it received unchanged (cleanHarnessMessages only edits text, it drops no message). Kept text replies were followed by model_usage in the same way, so the session file does not show why these four were left out. Next step if wanted: OMP's continue/resume path (omp://rpc.md `resume`). With the fix, such a re-send gets a fresh conversation that is told to discover first.

Note 1, dev isolation bug: log.ts, auth.ts and turn-budget.ts read ~/.config/opencode-m365 from the home directory and ignore M365_CONFIG_DIR. The first dev run (07:20-07:23Z) therefore appended to production's debug.log and authenticated with the top-level account's cache there. Nothing else changed; production :4141 (pid 64107) was never restarted. Since 07:23Z the dev instance runs with HOME=/tmp/m365-dev-home (isolated), as docs/native-mcp.md does. Recorded in RULES.md.

Proposal
1. Reproduce before merging: drive a real OMP session (full tool set, long history) against :4241 through a copy of production's agent/account setup, with old and new wording, including a mid-session dev restart. Free models only. Needs a way to point one OMP session at :4241 (a separate New API channel or a direct provider entry); that is a settings change, so asking first.
2. Merge the instrumentation (cefd92d) to staging now, independent of 1: it is diagnostics only and would have answered today's questions from production logs. Needs approval, plus approval for the :4141 rebuild/restart to get the logs into production.
3. Keep c1d963b (wording) on the branch until 1 shows a difference.
:4241 stays up on the fix build.
