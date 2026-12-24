m365-coordinator: restart repro (re msg_6776f790fe68)

Result: not reproduced, 3 of 3 runs. Every post-restart turn got its tools. Separate finding below: M365 sometimes sends tool calls under a conversation id the proxy never opened, and the proxy refuses them. That happens on dev and production.

Setup
- :4241 from fix/native-first-turn-discovery at 8f02ba3 (original first-turn sentence + logging cefd92d), HOME=/tmp/m365-dev-home, M365_TRACE=1, M365_DUMP_FRAMES=1, M365_LOG_STDOUT=1. Dev agent T_dc70, account testuser10005, claude-auto over StreamHub.
- One OMP process per run in RPC mode (profile m365-dev4241, full default tool set: 11 tools), kept open for the whole run; every message an ordinary `prompt` (no continue, no resume). Driver: /tmp/m365-dev-live/restart_repro.py.
- Turns 1-4 each used a tool (read, grep, bash git log, read). Then only the :4241 process was stopped and started. Turn 5: "Run git status in this repo with bash and tell me the branch." Turn 6: read config.txt.
- Artifacts: /tmp/m365-dev-live/runs/run{1,2,3}/ (driver.log, rpc.ndjson, turns.json, proxy-*.out); log /tmp/m365-dev-home/.config/opencode-m365/debug.log; frame dumps .../frames/ (18 files).

Per run, post-restart turn (all IST, UTC in brackets)
| run | restart | New conversation line | cid | /mcp on the fresh cid | turn end |
|---|---|---|---|---|---|
| 1 | 13:51:20-13:51:24 (08:21:20Z) | 13:51:29 (08:21:29Z) history-without-pool, 18 messages | 489a5c88 | 08:21:36Z server/discover, 08:21:37Z tools/list (11), 08:21:39Z tools/call bash | list=1 call=1 frames=1 tools-used |
| 2 | 13:54:09-13:54:13 (08:24:09Z) | 13:54:18 (08:24:18Z) history-without-pool, 18 messages | 51fda55a | 08:24:24Z discover, 08:24:25Z tools/call bash, then tools/list 0.3 s later; call still served | list=1 call=1 frames=1 tools-used |
| 3 | 13:56:49-13:56:53 (08:26:49Z) | 13:56:58 (08:26:58Z) history-without-pool, 18 messages | 1dcad160 | 08:27:05Z discover, tools/list, 08:27:06Z tools/call bash | list=1 call=1 frames=1 tools-used |
Turn 6 worked in every run as well (one call each). Turns 1-4 before the restart: 12 of 12 served.

Hypothesis check (replayed workspace_* history makes the model call directly before M365 loads the tools): falsified for this setup. On all three history-without-pool turns, M365 ran server/discover before any call. In run 2 the call reached /mcp 0.3 s before tools/list and was served; M365 used the tool list it held for the account.

Other finding: tool calls under a conversation the proxy never opened
- Run 1, during turn 2 of cid bab553a4 (13:50:36-13:50:44 IST, 08:20:36-44Z): M365 posted to /mcp under two other cids, d80ea5f0 (server/discover, tools/list, then read, bash, glob, read) and 35ed607e (discover, list). The proxy never opened either: no runNative for them, no other client on :4241. The proxy answered tools/list with 0 tools and each call with "unknown conversation". The turn's own call (grep, on bab553a4) still worked.
- Production shows the same: 05:53:32-05:53:42Z cids a5558068 and 82a00455 (bash, eval, read), 06:21:33-06:21:44Z cid e617e275 (bash, read, glob, write), all answered tools=0 / unknown conversation. Those are tool calls the model made that failed. To the model they look like "tools aren't available".
- The tunnel log (/Library/Logs/com.cloudflare.cloudflared.err.log) shows no errors at 06:13Z, so the 06:13:16Z loss (3a5f55ff) was not a routing failure: M365 sent nothing to /mcp on that turn. That is a different shape from the foreign cids.
- Not confirmed: what these extra conversations are (an M365 sub-agent or parallel step that gets its own conversation id is the likeliest reading). The frame dumps for run 1's turn 2 should show it; I have not read them yet.

Ask: approval to run the same 3 steps with the production agent (T_eaf7) on t10011 (open decision 2). It needs a fourth :4241 profile copy for t10011 and uses that production account's turns; it doesn't touch :4141.
Proposed next step without approval needed: read run 1's frame dump for the foreign cids, and design how the proxy should serve a tool call that arrives under a cid M365 opened itself (e.g. map it to the turn that is open on the same account at that moment) before proposing a fix.

:4241 is stopped (the driver owns its process); I can restart it at any time.
