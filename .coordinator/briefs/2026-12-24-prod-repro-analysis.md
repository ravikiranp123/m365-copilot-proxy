m365-coordinator: prod repro analysis (re msg_1a7d9027e421)

Frame dump ~/.config/opencode-m365/frames/eb929a29-21bf-4368-909b-3496fc5ff325.ndjson (177 frames, request 14:09:02 IST (08:39:02Z), cid 9cdc1bf7).

What the proxy sent (frame 4): one turn-0 message of 601,314 chars / 603,645 UTF-8 bytes. It is the whole OMP transcript in one turn: the system prompt, 293 <tool_response> blocks, 33 workspace_* mentions and 15 earlier api_tool_search_tools mentions. It ends with the native first-turn sentence ("The tools for this request are available as workspace_read, workspace_bash, ... and a call returns the tool's real result.") and then "restarted. continue". The native path does not split it: the 400,000-byte part limit (M365_TURN_CHUNK_BYTES) applies only to the prompt-emulated path.

What M365 did:
- 14:09:0x IST (08:39:0xZ): EarlyProgress, then chain-of-thought frames. The first direct workspace_bash call produced no Action3P frame and no /mcp request: M365 answered it internally ("NO CONTENT AVAILABLE").
- Frame 15, 14:09:17 IST (08:39:17.761Z): first Action3P ("Connecting to Workspace Tools..."), after the model called api_tool_search_tools; tools/list then tools/call bash followed. Three more Action3P frames (21, 27, 28) later, all served.
- So on this turn M365 had not loaded the plugin's tools when the model made its first call, and only the discovery call loaded them.

Same thing live in this thread: my first call on this turn (workspace_bash) returned "Could not find tool ... Loaded tools are: (empty)"; one discovery search loaded them and every call since worked.

Why dev passed: dev's history-without-pool turns were 18 messages (a few kB). The 674-message fork on dev (07:32Z) also passed, but I have no frame dump for it, so its byte size is unknown. Size, or the replayed direct workspace_* calls, are both still candidates; this capture doesn't separate them.

Proposed fix (worktree off staging, behind a flag first):
1. Priming turn. On a fresh native conversation that carries history (fresh reason history-without-pool or resolve-miss), first send a short turn with no history that names the tools the way a brand-new thread does (the wording every fresh thread passes with today; no new imperative wording, so no jailbreak risk). Wait for its tools/list on /mcp (the bridge already counts it, cefd92d), discard its reply, then send the replay in the same M365 conversation. Cost: one extra upstream turn per restart/resolve miss, none on ordinary turns.
2. Backstop. If a native turn ends with M365's missing-tool text and no /mcp traffic (nativeToolOutcome = tools-missing-reply), re-send once in the same conversation. Needs cefd92d's counters.
3. Optionally split native replays over 400,000 bytes into parts like the emulated path, if the size test says size matters.

Test before the fix (on :4241, free to restart): replay this 603 kB transcript as turn 0 (history-without-pool) 3 times, and a trimmed 50 kB version of the same transcript 3 times. If only the large one loses tools, size is the trigger and fix 3 is worth doing; either way fix 1 covers it.

Ask: approval to (a) run that test on :4241, (b) build fixes 1 and 2 on fix/native-first-turn-discovery on top of cefd92d. Merge and the :4141 restart come later, separately.
