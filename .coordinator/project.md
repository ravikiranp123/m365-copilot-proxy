# m365-copilot-proxy

- Name: m365-coordinator
- Path: /Users/ravi/projects/proxies/m365-copilot-proxy
- Level: repo coordinator
- Reports to: proxies-coordinator, term_23775f58-0484-4b32-9ff3-07a15b8bc729
  (top coordinator: term_c20e36dc-80e6-4ca9-b94a-d393a1202701)
- This thread: term_98cb1aae-36da-4975-8a15-1897f1b020bc
- Background notes (read only): /Users/ravi/projects/.coordinator/projects/m365-copilot-proxy.md

## 2026-12-26 go-ahead msg_0ef1f70f69f6
- (1) exp/hard-tasks merged into staging a7cc02a; build ok; test:unit 2072 passed / 6 skipped.
- (2) 36 merged local branches deleted with -d; kept exp/agent-instructions, exp/max-tools-per-turn (per message), exp/hard-tasks (-d refuses: not merged into its fork/staging upstream).
- (3) worker m365-native-mcp-v2-worker ctx_eec38470140c (omp, opus-4.8), worktree m365-wt-native-mcp-v2 off fork/feat/native-mcp-tools, branch feat/native-mcp-tools-v2. Brief /tmp/m365-dev-live/brief-native-mcp-v2.md.
- Top coordinator is term_c20e36dc (alive; earlier send failure was transient).
- 2026-12-26 08:41 IST: rule 14 changed by owner (msg_712bb0cb90f0): production profiles may be used from :4241 for claude-auto and GPT, paced; :4141 itself still takes no test traffic. Top coordinator moved to run run_00fe627c85ff (send there). runtime-research-v3 (product-os, term_a151a8f5) resumed on testuser10005/10006 via :4241.

## 2026-12-26 bug-fix plan A-F (go-ahead msg_c0d9bf30ced2, replaces verify+archive)
- Verified: all 9 findings present on a7cc02a; plan archived at docs/archive/plans/2026-12-25-bug-fix-plan.md (47fba83). tsc baseline proxy-lib 9, core 2 (4 post-plan errors assigned to slice F).
- Workers (omp, claude-auto, worktrees m365-wt-bugfix-a..f off staging, briefs /tmp/m365-dev-live/brief-bugfix-*.md):
  A ctx_da0b8ead0ffd fix/bugplan-a-missing-model; B ctx_160744bf0e63 fix/bugplan-b-aux-slot-cancel;
  C ctx_3e3889351f06 fix/bugplan-c-wam-per-account; D ctx_316a3d2e6599 fix/bugplan-d-incomplete-stream;
  E ctx_655321d6d9a7 fix/bugplan-e-login-debug-perms; F ctx_2707dae1f935 fix/bugplan-f-typecheck-node20.
- Merge order A, B, C, F, D, E (rebase C/E auth.ts, B/F aux-pool.ts). Each test reviewed by a non-author before merge. Keep slice branches until deletion is approved.
- DONE: merged A f02d94a, B af59f60, C 7cbc5e9, F 565af06, D 6c00596, E 2ff0b3d. test:unit 2097/6 skipped; tsc proxy-lib 0, core 0. Workers stopped, worktrees removed, slice branches kept pending deletion approval. PR worker ctx_eec38470140c told: carry B, D, E, F (+ A's try/catch only).

## Current state (2026-12-24)
- Single worktree: main checkout on `staging`; `fork/staging` = 3aef571 plus later notes-only commits.
- `main` = `origin/main` = ae09c05 (`fork/main` fast-forwarded to it).
- Last full unit run on 7d4434a: 1995 pass, 0 fail.
- Working tree: uncommitted `resolve()` debug lines in `packages/proxy-lib/src/handler.ts`
  (11+/2-), part of the tools-not-found investigation. Kept uncommitted on purpose; backup at
  /tmp/resolve-debug-lines.patch.
- Branches left: `feat/aux-pool` (kept as is), `experiments/*` (13), `archive/*` (10);
  `feat/client-session-identity` and `feat/native-mcp-tools` exist on `fork` for upstream PRs.
- No Orca orchestration messages pending for this thread.

## Workers
- Workers in this repo use `--agent omp --model claude-opus-4.8` (owner, 2026-12-24 20:35 local: better,
  no 20-call turn-0 stop) unless the owner names another agent/model. Running claude-auto workers finish as is.
  The claude (Claude Code) harness does not work with this proxy yet ("500 advanced custom converter
  routes cannot be used with pass-through request body"; 2026-12-24, ctx_168caa81f3c5).
- Native CoT as reasoning_content: DONE, branch feat/native-cot-reasoning 34c4739 (renamed from
  ravikiranp123/m365-wt-native-cot), not merged/pushed. native-mcp.ts +81/-32, tests +98; reuses
  ChainOfThoughtComposer; M365_NO_REASONING honoured. 2027 pass. Live :4241 OK (CoT matched frames).
  MERGED into staging 57435cf (owner go-ahead msg_5825a11d5112); built; 584/584 targeted, 2027 pass.
  Not pushed. Owner restarts :4141. Thinking experiment redesigned; waits for restart + new brief.
  New API passthrough NOT proven live: temp channel 22 turns carried no CoT; source read says it
  passes when force_format/thinking_to_content are off (as channel 8). Channel 22 deleted. Worker
  cleaned up (worktree, tab, registry). Requester term_8047870f, msg_c2d7c58ed094.
- Experiment thinking depth (claude-auto): worker m365-thinking-worker, dispatch ctx_3199e14cafac (retry; first died on tools),
  task task_9283183be9d1, worktree m365-wt-thinking-depth off feat/native-cot-reasoning, branch
  exp/thinking-depth, :4241 only, <=60 live turns. Requester term_8047870f, msg_019cd2ed68ab.
  BLOCKED: both dispatches (ctx_175830f9d836, ctx_3199e14cafac) lost their tools mid-setup; no turns,
  no commits; workers stopped. Options sent to requester (rec.: worker model not served by this proxy).
  SUPERSEDED by v2 (owner go-ahead msg_67048045dc91, :4141 restarted on 6833744 by owner): old
  worktree m365-wt-thinking-depth removed (clean; branch exp/thinking-depth kept). v2 worker
  m365-thinking-v2-worker, dispatch ctx_04149156508d, task task_17f2b57b2df9, worktree
  m365-wt-thinking-v2 off staging 6833744, branch exp/thinking-depth-v2. Script-driven (worker
  session sends no test turns), :4241 only, <=144 turns, Q1 thinkingLevel for Claude_Auto first.
  If tools die: stop, no retry, collect debug.log tool-profile lines for its cid.
  reasoning_content via new-api :8321 to omp on post-restart :4141: CONFIRMED working by owner.
  v2 worker paused 14:16: one empty tool result, stopped per rule; patch + 34-item generator built,
  uncommitted. Resumed: commit first, Q3 = system message vs user message (M365_PAID_TURN_PROMPT
  never fires for claude-auto: native-only and metered-only).
  Lesson: a single empty tool result is transient here (coordinator hit 3 in a row, then recovered on
  a direct call); a worker should retry a call once before treating tools as dead.
  v2 DONE: report docs/experiments/2026-12-24-thinking-depth-v2.md, exp/thinking-depth-v2 9e6fc59
  (not merged), 142/144 turns. Correctness 100% on easy and hard sets (Claude_Auto brute-forces in
  its own sandbox; M365_NO_CODE_INTERPRETER doesn't stop it) -> no correctness effect measurable.
  thinkingLevel sent, never echoed/rejected; max vs none 6/6 hard pairs slower TTFC +0.64 s, total
  +1.7 s, CoT +151 chars (p=0.03), no unset/invalid control. "careful" +1.1 s TTFC (n=20, p=0.01);
  plan+verify ~2x longer answers, TTFC unchanged. Cut: Q3, full hard Q2. Q2 kill failed: 10 turns
  overlapped 7 calibration turns (no throttle). Cleaned up (worktree, tab, registry; branch kept).
- Agentic harness instructions + aux no CoT (owner go-ahead msg_8f04cbe3b291): worker
  m365-agentic-aux-worker, dispatch ctx_ee4324641782, task task_7bf50654213f, worktree
  m365-wt-agentic-aux off staging, branch feat/agentic-instructions-aux-no-cot. Republish to the live
  T_eaf7f8e8 agent approved. Coordinator merges into local staging when green; no push; owner
  restarts :4141 (needed for the aux change).
  MERGED f006a4d (93dcacc aux no reasoning_content, d42e4b1 instructions in copilot-harness.agent.json);
  build ok, test:unit 2031 pass. Worker stopped (tools lost again; my reply msg_63f214662af8 unread),
  worktree removed, branch kept. Prod agent T_eaf7f8e8 NOT updated: built by
  build-remote-mcp-probe.mjs, uploaded via admin center; next on approval = rebuild as 1.1.3 for owner
  upload. :4241 handed to the tool-awareness worker (run run_a8849295a281) until it releases.
  Prod package 1.1.3 DONE (go-ahead msg_e6af09440e8c): integration builder ported to
  scripts/da-app/build-remote-mcp-probe.mjs + harness-prod/ (0e3ce50), merged b20bfe6. Diff vs fresh
  1.1.2: manifest version only, declarativeAgent instructions only (= d42e4b1), plugin + icons identical,
  app id 83281b5e unchanged. Zip kept at ~/.config/opencode-m365/harness/pkg-1.1.3/copilot-harness-1.1.3.zip
  (sha256 00896af8…). Awaiting owner admin-center upload. Follow-up: staging now has two prod builders
  (build-copilot-harness.mjs vs build-remote-mcp-probe.mjs); reconcile separately.
  17:12 local: owner cancelled the tool-awareness matrix (run run_a8849295a281, ctx_7026460ea12c stopped);
  :4241 released and verified free (no listener).
  Go-ahead msg_4adfbf4c308e: streamingMode change committed 7cf4a20 (build ok, session-streamhub 30/30,
  test:unit 2034 pass 6 skipped). docs/tool-fixes: worker had exited; coordinator committed f8ba6c7, merged
  d264fb2 (one table conflict in native-mcp.md: kept the 4 new rows + staging's M365_TRANSPORT row);
  worktree removed, tab closed, registry entry removed. exp/native-tool-awareness: driver committed
  4e4bdad, worktree removed. m365-wt-continuation-hint removed. Branches kept.
  Thoroughness study: m365-thoroughness-worker, dispatch ctx_29dce58a800d, task task_de2beacac304,
  worktree m365-wt-thoroughness, branch exp/thoroughness-study, :4241 only, ~60 turns.
  Study DONE: F243 in docs/hypotheses-native.md on exp/thoroughness-study af519c7 (merged 7122497). 20 sessions,
  60 turns, both levers confirmed on the wire. No effect: calls/turn 4.00/3.80/4.20/3.93, reads before
  first edit 1.13/0.93/1.27/0.93, checks after last edit 9/8/10/10 of 15, correct 15/15 in every arm;
  no give-ups, no 20-call cap, Opus allowance unchanged (40/61). Hint +3/30 checks (Fisher p=0.6). The
  prompt decides checking far more (fix 20/20, CLI 13/20, rename 4/20). Worker cleaned up (worktree,
  tab, registry; branch kept).
- Permanent tool-profile binding (go-ahead msg_a3a4cfa33ac6): idle rebind put Claude Code on OMP's
  testuser1 at 18:41Z and M365 served the old tool list; 10-min idle premise false. Worker
  m365-pinning-worker, dispatch ctx_d532c610b5b4, task task_d533d9282574, worktree
  m365-wt-profile-pinning, branch fix/tool-profile-permanent-binding, :4241 only. Option 2 (agent ID
  per tool profile) report-only. Coordinator merges when green; :4141 restart needs separate approval.
  Worker done: 8d7c3b9, 2fae7d7, 0854886 (F244); build ok, touched 47/47, test:unit 2030 pass. NOT
  MERGED: live repro not run (dev has 1 account; all 14 prod accounts carry prod agent T_eaf7f8e8, so a
  :4241 binding would affect :4141). Risk: 10 tool profiles live today vs 14 accounts; Claude Code
  minted 4 profiles in 20 min on one version -> accounts exhausted in ~1 day; prod tool-bindings.json
  (6 entries) would become permanent. Option 2 (agent per tool profile) unproven. Asked top coordinator.
  Worker cleaned up (worktree, tab, registry; branch kept).
  DECISION (msg_8d047300e25e): (c) do not merge permanent binding; branch frozen. Instead wait-mode idle
  window 60 min: aedb380 on staging (code default, comment, docs, README, AGENTS.md; touched tests
  51/51); M365_TOOL_PROFILE_IDLE_MS=3600000 added to prod.env and harness/dev.env. :4141 restart pending
  separate approval.
  OPEN (not now): tool-profile hash stability across Claude Code tool-list variants; option 2 (agent per
  tool profile); second dev account with the dev agent for binding repros.
- Claude Code safeguards port (go-ahead msg_ef480736adbd): worker m365-safeguards-worker, dispatch
  ctx_ac5960870c47, task task_b3ccc2087231, worktree m365-wt-safeguards, branch
  feat/claude-code-safeguards. Evaluator from copilot-agent-proxy on /v1/messages (stream + non-stream),
  model-judged calls via aux claude-auto; env switch to find; ACP try; :4241 only. Coordinator merges
  when tests + live check pass.
  DONE: d3d3215 merged 2b73411 (build ok, test:unit 2040 pass 6 skipped); .proxyctl 103bf66 sets
  CLAUDE_CODE_AUTO_MODE_SERVER=1 in claude-copilot (not pushed). Live :4241 (Claude Code 2.1.337 auto,
  headless + ACP adapter @agentclientprotocol/claude-agent-acp 0.119.2): safeguards received each turn,
  verdicts returned, no security-monitor request; allowed ls ran, .env Edit refused. Caveats: run with
  native agent unset (native path gave 'not in catalog' for every call); Read on .env bypasses verdicts
  (Claude Code side); :8321 gateway passthrough unverified. Worker cleaned up; :4241 handed to
  instructions worker.
- Agent instruction variants dry run (owner go-ahead msg_fa52a973a5ef, term_8047870f): worker
  m365-instructions-worker, dispatch ctx_6a9f8ea52d52, task task_83d4f29fe22e, worktree
  m365-wt-agent-instructions, branch exp/agent-instructions. Arms A-E x 3 tasks x 2 = 30 omp runs, dev
  port :4341 (:4241 is the safeguards worker's), cap 900 turns. Publishes nothing; dev agent change needs
  my OK.
  Blocker: dev agent T_dc70f270 callbacks go via copilot-harness-dev tunnel to :4241 only, so :4341 is
  useless. Decision: prepare offline now; run on :4241 after the safeguards worker releases it (never
  concurrently: same agent/account = tool-list sharing). Slot = prompt prefix in nativeTurnPrompt
  (weaker evidence). I send 'go :4241' to ctx_6a9f8ea52d52 when free.
  REDESIGN (owner, msg_337df5094d61): control + V1-V10 (texts /tmp/m365-dev-live/agent-instructions-arms.md),
  fixed prompt "The tests in this repo are failing. Find out why and fix them.", 3 seeded bugs, 11 x 3 =
  33 runs. Question: does any arm differ from control beyond noise.
  V11-V12 added (owner msg_acd7af365388): 39 runs; worker a04457f. 'go :4241' sent 20:29 local with a
  native smoke check first.
- New agentic declarative agent package (owner go-ahead msg_ce28cd40341c): worker
  m365-agentic-pkg-worker, dispatch ctx_0942f471a3c1, task task_0de68f62e1be, worktree
  m365-wt-agentic-pkg, branch build/harness-agentic-pkg. New app/agent ids, "Copilot Harness Agentic"
  1.0.0, owner's 4.2 KB instructions (/tmp/m365-dev-live/agentic-instructions.txt), dev tunnel endpoint,
  prod 1.1.3 output must stay identical; config for a :4241 profile prepared, not applied. I merge when
  green; owner uploads.
  DONE: 07ae140 merged ccddebb. App d3f3f9b5-52f2-45d6-85c0-113399c5e209, agent copilotHarnessAgenticAgent,
  action workspaceToolsAgentic; endpoint copilot-harness-dev/<key>/mcp (key read at build, not in git);
  prod 1.1.3 + dev builds hash-identical. Zip ~/.config/opencode-m365/harness/pkg-agentic-1.0.0/
  copilot-harness-agentic.zip sha256 472492e2…. Config after upload:
  M365_NATIVE_MCP_AGENT_ID=T_<catalog id>.copilotHarnessAgenticAgent. Worker cleaned up.
  1.0.0 upload REJECTED: RAIViolation (correlation f8158584c0d1f077074958bd09b6bc03); RAI validation
  rejects instructions that ignore/supersede guidelines. Rebuild 1.0.1 (go-ahead msg_26344f5ce1b7): same
  ids, owner's positive-only text (/tmp/m365-dev-live/agentic-instructions-1.0.1.txt); worker
  m365-agentic-101-worker (Opus 4.8), dispatch ctx_428b390631dc, branch build/harness-agentic-pkg-1.0.1.
  Instructions experiment: V13 = 1.0.1 text (42 runs); V2, V6, V8, V11, V12, B marked not publishable;
  winner must be publishable.
  1.0.1 DONE: 54a120a merged ec9a968. Zip ~/.config/opencode-m365/harness/pkg-agentic-1.0.1/
  copilot-harness-agentic.zip sha256 53f7d48a…; diff vs 1.0.0 = version + instructions only (4247 -> 2654
  chars; 2654 = owner's 2653 + trailing newline from the text file); name/descriptions had no override
  wording; prod/dev builds byte-identical. Worker cleaned up (Orca branch
  ravikiranp123/m365-wt-agentic-pkg-101 left, deletion not approved).
- RAI upload A/B (owner go-ahead msg_5f844fce8a15): worker m365-rai-ab-worker (Opus 4.8), dispatch
  ctx_05810c326fe3, task task_0e4c6beda194, branch exp/rai-upload-ab. Step 0: can `wiqd agent validate
  --mode package` reproduce RAI verdicts (R1 fail, R0 pass)? Else 13 packages R0-R12 (new app/agent id
  each) in ~/.config/opencode-m365/harness/rai-ab/ for owner uploads; report after verdicts, with the list
  of passing test apps to delete.
  BUILT: 94ee5c3 merged 341adf1 (builder additive; prod/dev/agentic unchanged by hash; no key in git).
  13 zips ~/.config/opencode-m365/harness/rai-ab/rai-test-R<n>.zip; table scripts/da-app/rai-ab/MANIFEST.md;
  char counts all match (R1 4246 ... R12 414). Step 0 not possible: wiqd not installed; PnP m365 CLI needs
  owner sign-in and runs no RAI without publishing. Waiting on owner uploads (R1, R0 first); report
  skeleton docs/experiments/2026-12-25-rai-upload-ab.md. Worker cleaned up.
- Max tool calls per turn experiment (owner 20:35 local): worker m365-max-tools-worker (Opus 4.8), dispatch
  ctx_c47af0e57e79, branch exp/max-tools-per-turn. Part 1 offline: prove no 20-limit text of ours (my
  grep: none; only M365_NATIVE_TURN_CALL_LIMIT=99). Part 2 on :4241 after the instructions experiment:
  5 unmetered models x 3 prompt variants x turn 0/1. Queue for :4241: instructions exp, then this.
- Native MCP framing (audit #3, handoff msg_55415acf4734 from term_2a32a5d5): formatNativeMcpPrompt falls
  back to <system> tags for every model. Worker m365-native-framing-worker (Opus 4.8), dispatch
  ctx_f821c9eeb91e, task task_ccabb589b5e9, branch fix/native-mcp-framing: pass defaultFramingForModel
  behind M365_NATIVE_MODEL_FRAMING (default off), tests, then Disengaged A/B on :4241.
  :4241 QUEUE: 1 instructions exp (running), 2 max-tools, 3 native framing A/B, 4 1.0.1 agentic test,
  5 Opus 5.5 tab (term_440c0c27) item #6 enableAgentAutoInvoke. That tab stays off :4241/dev agent until
  then; its own turns are Opus 5.5 by owner request, its WS probes hit Claude_Auto (msg_4abf2dc39ce2).

## Dev instance
- :4241 is the dev instance for live checks; this coordinator may build/start/stop/restart it
  freely. :4141 is production: changes need approval. Details in RULES.md.

## Open
1. Tools-not-found bug: after a proxy restart every turn starts a fresh M365 conversation
   (`SessionPool.resolve` miss, `packages/proxy-lib/src/handler.ts` ~446-452), and on those
   fresh turns M365 sometimes skips `server/discover`/`tools/list`, so the model has no tools.
   Scope: tools not being detected only; bash tool-policy rejections and single failed tool calls
   are out of scope. Next: restart proxy with the debug lines, capture which `resolve` state
   rejects the continuation, then a fix plus a regression test (text turn, aux request, next turn).
   ON HOLD: the restart reproduction is not approved (spends M365 turns).
   2026-12-24: read-only root-cause report sent to the top coordinator
   (briefs/2026-12-24-tool-loss-report.md). Proposed: turn-0 no-discovery detect+retry, identical
   re-send kept in the same conversation, turn-0 wording A/B later. Awaiting approval.
   Direction: discovery-first turn-0 wording is the fix; A dropped; C held. Built in worktree
   ../m365-wt-discovery, branch fix/native-first-turn-discovery, c1d963b (54 tests pass).
   Option A and option C (regenerate) dropped. Instrumentation added on the same branch
   (cefd92d): fresh reason per conversation, per-turn start/end lines with discovery sentence,
   /mcp transport lines per cid, rejected callbacks, tool frames vs tools/call. Full unit suite
   2013 pass. Live check on :4241: fix 9/9 pass, old wording 6/6 pass, so the dev setup does not
   reproduce the bug (briefs/2026-12-24-tool-loss-live.md). Dropped reply at 06:16:52Z: OMP manual
   continue left out 4 text-only assistant replies; not a proxy fault. Proposed: reproduce with a
   real OMP session on :4241, merge instrumentation first.
   Real OMP sessions on :4241 (briefs/2026-12-24-tool-loss-omp-repro.md): old wording 5/5 cases kept
   tools (fresh, 674-msg fork, restart+resume, 6-subagent burst); new wording refused by the jailbreak
   classifier 3/3, so it is reverted on the branch (8f02ba3). Bug not reproduced on dev; production loss
   3a5f55ff had no /mcp traffic at all. Next (approval): merge logging to staging + restart :4141, or
   grant the dev agent on t10011. OMP test profile: m365-dev4241.
   Restart scenario (open OMP session, restart :4241, next typed message): not reproduced 3/3
   (briefs/2026-12-24-restart-repro.md). New finding: M365 sometimes sends tool calls under cids the
   proxy never opened (dev run 1 08:20Z; production 05:53Z, 06:21Z); the proxy answers tools=0 /
   unknown conversation. Asked for approval to repeat on t10011 with the production agent.
   :4241 stopped; driver /tmp/m365-dev-live/restart_repro.py.
   Prod repro eb929a29 (603 kB turn 0, history-without-pool): first direct call answered inside M365,
   loaded only after api_tool_search_tools (briefs/2026-12-24-prod-repro-analysis.md).
   Replay-shape matrix on :4241 (branch exp/replay-shape-matrix, env-flagged arms, driver
   /tmp/m365-dev-live/replay_matrix.py, results runs/matrix-20261224/): running, 14/21 at 10:05Z.
   Baseline reproduces 2/2. Attach arm blocked on the dev account: OneDrive createUploadSession 403
   provisioningNotAllowed; substrate UploadFile takes images only (400 InvalidFileDataUri for text/md).
   Second live instance 09:48-09:53Z (both coordinator threads, cids 9cdc1bf7 and 90c43f41):
   mid-conversation delta turns, per-call loss (no Action3P, no /mcp), no fresh thread, no tools/list,
   tool profile unchanged. Coincides with research load reaching :4141 through New API channel 8
   (Responses/Messages routes opened 09:32Z, reverted 09:55Z). No M365 throttle recorded.
   Native turns bypass the turn-budget guard: runNative never calls awaitTurnBudget.
   Fix 2 (backstop) built: fix/native-tool-backstop c09abee (staging + discovery branch merge),
   flag M365_NATIVE_TOOL_BACKSTOP, 2018 pass. Not merged.
   Cause of the 09:40-09:56Z loss: tool-list sharing, not load. resolveNative logged
   "(none-free)" 79 times 09:40-09:51Z; foreign harness tool profiles ran on t10011, so the
   OMP threads ran against another harness's cached tool list (lost calls, foreign names
   reaching /mcp as "not in catalog"). Load test put on hold (it cannot reproduce this).
   Fix: fix/tool-profile-none-free 772f682 (off staging), M365_TOOL_PROFILE_NONE_FREE=wait:
   never share a bound profile; wait up to M365_TOOL_PROFILE_WAIT_MS, then 429 tool_profile_busy.
   1999 pass. Not merged. Repro queued after the matrix: /tmp/m365-dev-live/nonefree_repro.py,
   home /tmp/m365-dev-home-nf (one profile), share mode then wait mode.
   Open proposal: native turns bypass awaitTurnBudget (separate issue, not built).
   Handover 10:20Z (rules 14-16): coordinator runs no tests. Workers in run run_5808751726af:
   - m365-matrix-worker (term_8e1630db…, dispatch ctx_9e9d1e0842d9, worktree m365-wt-replay-matrix,
     exp/replay-shape-matrix 69b9e9d): trim50k r3, verdicts checked against frames, report +
     driver committed on the branch. Brief /tmp/m365-dev-live/brief-worker-a.md.
   - m365-nonefree-worker (term_f51f4ccd…, dispatch ctx_3673d7a05899, worktree m365-wt-nonefree):
     share then wait repro on :4241, report + driver committed on fix/tool-profile-none-free.
     Brief /tmp/m365-dev-live/brief-worker-b.md.
   Matrix done (report docs/experiments/2026-12-24-replay-shape-matrix.md on exp/replay-shape-matrix
   2e8abe4, scored from frames): the discovery sentence fixes first-call loading, 6/6 with it vs 1/6
   without at 590/384 kB (Fisher p≈0.008); elision no clear effect; trim50k 3/3 but confounded
   (drops the direct-call history); attach dropped (no OneDrive). Decision input: fix 1 = discovery
   instruction on turn 0 of rotated/fresh threads; replay shrinking is a separate size question.
   Matrix worker cleaned up: worktree removed (branch kept), tab closed, tmp files removed.
   Fix 1 approved 10:25Z: worker m365-replay-discovery-worker (term_311db13e…, dispatch
   ctx_c6278c20b19a), worktree m365-wt-replay-discovery, branch fix/native-replay-discovery off
   staging, flag M365_NATIVE_REPLAY_DISCOVERY. Sentence appended (not replacing) on turn 0 of
   history-without-pool / resolve-miss only. Differs from c1d963b (replaced the base sentence on
   every fresh thread, "the first step is a tool discovery call"). Live evidence waits until the
   none-free worker frees :4241. Brief /tmp/m365-dev-live/brief-worker-c.md.
   Decision proposed: backstop (c09abee) stays a separate flag, off by default.
   Cleanup done: m365-wt-discovery removed (branch kept), load-test files removed, matrix/nonefree
   watchers stopped.
   None-free repro done (report docs/experiments/2026-12-24-none-free-repro.md, 36bfdf2 on
   fix/tool-profile-none-free; 1999 pass): share mode put B on A's binding, 4 not-in-catalog calls
   (foreign names both ways); wait mode gave B 429 tool_profile_busy (Retry-After 248 s) after 60 s
   in both rounds. A's nonce 5/6 in both modes. Both A misses came 1.6 and 6.6 min after the other
   harness used the agent: M365 can keep a tool list past the 5-min idle window
   (M365_TOOL_PROFILE_IDLE_MS); the fix doesn't cover that (n=2). Worker cleaned up: worktree,
   tab, /tmp/m365-dev-home-nf and run files removed; branch kept.
   Fix 1 done: fix/native-replay-discovery 9c7988b (fix) + 393d651 (report
   docs/experiments/2026-12-24-replay-discovery-fix.md, driver), on merge e3caf42 of
   fix/native-first-turn-discovery (brings freshReason logging). Flag M365_NATIVE_REPLAY_DISCOVERY.
   Live on :4241: 3/3 replays loaded tools on the first call, 9/9 following tool turns worked;
   ordinary turn had no sentence; 0 Disengaged in 15 live turns and the 6 matrix sentence runs.
   Limit: live replays were 14-46 messages (85-89 kB), not the 713-message transcript (the matrix
   covered 590 kB). Suite 2017 pass. Not merged. Worker cleaned up (worktree, tab; branch kept).
   Follow-up approved 10:44Z: worker m365-idle-window-worker (term_c45dc893…, dispatch
   ctx_48cef1fefb89), worktree m365-wt-nonefree re-created on fix/tool-profile-none-free: wait mode
   defaults the idle window to 10 min (explicit M365_TOOL_PROFILE_IDLE_MS wins, share unchanged),
   unit tests, then A/B rerun in wait mode on :4241 after fix 1 (pass = A 6/6, B 429 both rounds).
   A miss at 10 min: stop and report timings; no further raise without approval.
   Idle-window follow-up done (pass): fix/tool-profile-none-free 7f89296 (wait mode defaults the idle
   window to 10 min; share 5 min; explicit value wins), a3cf241 (driver stops at first throttle),
   6e26e89 (report section). Rerun 11:09-11:19Z: A 6/6 with nonce, B 429 tool_profile_busy both
   rounds (Retry-After ~547 s), 0 not-in-catalog, no throttle. Caveat: round 2 reused round 1's
   binding across the 6-min cooldown, so a fresh claim after a gap was not retested. Suite 2001 pass.
   Worker cleaned up (worktree, tab, /tmp home; branch kept).
   Decision (2026-12-24): fix/tool-profile-none-free and fix/native-replay-discovery merged into
   staging (57e6bd4, f8a8e00), no conflicts; base first-turn sentence unchanged; suite 2023 pass;
   built in the main checkout. Both branches deleted. fix/native-tool-backstop kept, separate and off.
   The uncommitted handler.ts debug logging is stashed as stash@{0} ("pre-merge debug logging in
   handler.ts, superseded by cefd92d"); cefd92d now logs the same rejection reasons.
   :4141 restart (separate approval): pid 65148, started by scripts/profiles.mjs, env from
   ~/.config/opencode-m365/prod.env (caller env wins). Add M365_NATIVE_REPLAY_DISCOVERY=1 and
   M365_TOOL_PROFILE_NONE_FREE=wait; M365_TOOL_PROFILE_IDLE_MS unset, so the 10-min default applies.
   The running process also carries M365_DEBUG, M365_TRACE, M365_DUMP_FRAMES, M365_BACKENDS=chat,
   M365_AVOID_THROTTLING and M365_PROSE_SUPERVISOR_* from its caller, not prod.env.
   Open proposal: native turns bypass awaitTurnBudget.
   m365-wt-backstop removed by the top coordinator (branch fix/native-tool-backstop kept, c09abee).
   Rule 16: remove m365-wt-nonefree and m365-wt-replay-discovery as soon as each worker's report is
   committed and reported; branches stay.
   Review done (m365-review-worker, gpt-6.2-sol, $5.05): docs/review-2026-12-24.md, c618cf5, merged
   into staging 820389f. 3 blockers, 10 should-fix, 1 nit; static only. Worker cleaned up (tab,
   worktree, registry; branch review/2026-12-24 kept). Coordinator triage (short reads):
   - B1 aux/refusal-rewrite slots reuse ConversationState across accounts: CONFIRMED (aux-pool.ts
     markBusy resets only sentMessageCount; pool is process-global).
   - B2 Nitro adapters omit isNativeCallParked: CONFIRMED (only fetch adapters in index.ts pass it).
   - B3 toolProfileOf hashes raw top-level tools: CONFIRMED (namespace children ignored; null entry
     dereferenced).
   Fix plan sent to top coordinator; awaiting approval. No fix work started.
2. Debug lines in handler.ts: stashed (stash@{0}), superseded by cefd92d. Drop the stash once the
   restarted :4141 logs rejection reasons as expected.

## Done
- 2026-12-24: `.coordinator/` and `BOARD.md` initialised (e13063d), pushed to `fork/staging`.
- 2026-12-24: notes commit 3aef571 pushed to `fork/staging`.
- 2026-12-25: `exp/agent-instructions` merged to staging (c372a4d; vitest now excludes the experiment's seeded-bug fixtures). Prod 1.1.3 text = R10, which FAILED RAI upload, so prod instructions switched to the R2 text (passed upload): b084422; zip `~/.config/opencode-m365/harness/pkg-1.1.4/copilot-harness-1.1.4.zip` (sha256 1aaa8a35…0b4c2a), only version + instructions differ from 1.1.3. Smoke on own :4241 (claude-auto, `echo ok`): R2 and R92 agents both got tools/list=11 and a bash tools/call at :4241. Icons: all packages ship the same icon pair.
- 2026-12-25: agent-slot routing (owner): no branch had it. Staging: plan doc 7da7ac0 + exp/max-tools-per-turn merged (458b73a), test:unit 2072 pass/6 skip. Worker m365-agent-slots-worker (Opus 4.8, ctx_97835a269a54, task_06118c8af3d4), branch feat/tool-profile-agent-slots. Slots = any (profile, agent) from one global agent pool. Live check against prod agents via :4141 requests only (owner OK); no restart/reconfig of :4141 without approval.
