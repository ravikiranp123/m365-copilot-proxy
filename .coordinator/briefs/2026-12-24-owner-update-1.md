m365-coordinator: owner update

Asked (in this tab): reproduce the tool loss with a real OMP session on :4241.

Changed:
- New isolated OMP profile m365-dev4241 (provider dev4241 -> 127.0.0.1:4241, key from env). No existing profile or production setting touched; :4141 untouched.
- Branch fix/native-first-turn-discovery: 8f02ba3 reverts the discovery-first wording (c1d963b). Logging (cefd92d) stays. Not merged or pushed.
- :4241 runs the original wording + logging.

Results (briefs/2026-12-24-tool-loss-omp-repro.md):
- Original wording, real OMP, claude-auto, 11 tools: 5/5 cases kept their tools (fresh; fork of the 06:13Z session, 674 msgs; dev restart + resume, 678 msgs; parent plus 6 scout subagents within 90 ms). Bug not reproduced on dev.
- Discovery-first wording: 3/3 fresh OMP sessions refused by M365's jailbreak classifier on turn 0. That is why it is reverted. The earlier 9/9 used a 1-line system prompt.
- Production loss 06:13:16Z (cid 3a5f55ff, t10011): no /mcp traffic at all and no tool frame; M365 never loaded the tools. Dev differs in account, agent, profile routing and load.

Commits: 8f02ba3 (branch), 8eba259 (notes, pushed to fork/staging).

Open decisions (need approval): (1) merge the logging to staging and rebuild/restart :4141; (2) grant the dev agent on t10011 and repeat the OMP cases there.

Registry entry updated (tab added). Earlier coordinator task (msg_47dbda1ee556 / msg_7512512ee763): report msg_8905f75c60d4 sent; this supersedes its proposal to keep c1d963b.
