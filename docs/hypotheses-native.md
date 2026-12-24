# Reverse-engineering hypotheses — fork features

Fork-only hypotheses and live findings for the `feat/native-mcp-tools` (and
`feat/client-session-identity`) work, kept out of the upstream `docs/hypotheses.md`
so it stays merge-clean. Numbering continues from there.
---

## 78. Dec 21 2026 — client session identity: pi's session-affinity headers (phase 1, `feat/client-session-identity`)

**Question.** main keys an M365 conversation on `prompt_cache_key ?? user` (body) scoped by opener + tool
names; no HTTP header is read. pi only sends `prompt_cache_key` for `api.openai.com` or
`compat.promptCacheKeyMode: "enabled"`, so every pi config this repo writes keyed sessions by opener + tools
alone — two pi sessions opened with the same prompt shared one M365 conversation. pi *does* send
session-affinity headers when `compat.sendSessionAffinityHeaders` is true. Which headers, with what values,
and across which pi lifecycle events does the id change? (So the proxy can read them for identity.)

### F228 — pi sends three equal headers (`x-session-affinity`, `session_id`, `x-client-request-id`) = the session id; a new session gets a new id, `-c` reuses it 🟢 (n per event below; `scripts/pi-identity-capture.mjs`)

Dec 21, pi 1.10.0, `compat.sendSessionAffinityHeaders: true`, against a loopback OpenAI-compatible stub
(`scripts/pi-identity-capture.mjs`) that answers a fixed completion and records each request's identity
headers + `prompt_cache_key` + `user` + first user message, in an isolated HOME. No M365, no quota.

- **Headers.** Every request carried **three** headers, all equal to the pi session id (a UUIDv7):
  `x-session-affinity`, `session_id`, and `x-client-request-id`. It did **not** send `session-id`,
  `x-session-id`, or `x-conversation-id` (the proxy reads those too, for other clients). `prompt_cache_key`
  and `user` were **null** on every request — pi keys by header, not body, as the plan predicted.
- **`x-client-request-id` is the session id here**, not a fresh-per-request value, so the proxy must only
  trust it when it equals one of the session-affinity headers — which it does, but `x-session-affinity`
  already wins, so this is moot in practice. (Other OpenAI clients send a new `x-client-request-id` per
  request; the proxy ignores a lone one.)
- **Lifecycle (ids observed):**
  1. `pi -p "A"` then `pi -p "B"` (two separate runs) → **two different ids** (n=1 each):
     `…a0fe…` and `…a1a0…`.
  2. `pi -c -p "…"` (continue the last session) → **the same id as run B** (`…a1a0…`, n=1), and it re-sent run
     B's first user message ("second prompt, run B") — pi replays the whole session history on `-c`,
     consistent with the proxy's whole-history replay model (§47).
  3. a fresh `pi -p "…"` (a new session) → **a new id** (`…a2d0…`, n=1), distinct from 1 and 2.
  4. `/compact`: a TUI command, **not reachable through `pi -p`**; piping `/compact` to an interactive
     `pi` session over stdin produced 0 requests before the 20 s kill (the TUI doesn't read piped stdin
     lines this way). So whether a compaction keeps the id is **unresolved non-interactively**; it is
     informational only (today a shrinking history under the same id forks anyway — see the handler test
     "starts a fresh conversation when the history shrinks under the same id").

**Conclusion / what shipped.** Phase 1 reads these headers for identity ahead of the body, first non-empty
of `x-session-affinity`, `session_id`, `session-id`, `x-session-id`, `x-conversation-id` (plus
`x-client-request-id` only when it echoes one of those), then body `prompt_cache_key`, then `user`
(`packages/proxy-lib/src/client-identity.ts`, kill switch `M365_CLIENT_SESSION_HEADERS=0`). pi's own three
headers all resolve to `header:x-session-affinity`. With the headers on, two pi sessions that open with the
same prompt now land on two M365 conversations; a `-c` continuation stays on its own. The pi configs this
repo writes all set `sendSessionAffinityHeaders: true`. openclaw's `openai-completions` provider has no
per-session header forwarding, so openclaw sessions still key on opener + tools (+ body id) — noted, not
shipped.

### F228 live checks — entitled account (`claude-opus-4.8`, Dec 21 2026, proxy on :4241, isolated HOME)

The first live run used a Starter account where `claude-opus-4.8` returns `GptNotAvailable` by entitlement,
so only the Starter-servable `m365-copilot` could be exercised. Re-run on an entitled account (`ato`) with
`claude-opus-4.8` for all three checks, one thread at a time:

- **Check 1 — `scripts/pi-smoke-test.sh … claude-opus-4.8` (tool loop): FAIL, and not a phase-1 bug.**
  A plain non-tool `claude-opus-4.8` turn answers immediately (`Final response: PONG`), but every **tool**
  request Disengaged: `contentOrigin: "Apology"`, "Hmm…it looks like I can't chat about this." The proxy's
  own one-shot `relay_batch` retry (F22) Disengaged again, and a third hand-sent tool request ("List the
  files…") did too — 3/3, both baseline-then-`relay_batch` and the simpler prompt. The tool path attaches
  the agent (`agent=T_3a2a5dad…gpt.default`); the jailbreak classifier trips on the agent+tool prompt shape
  (F10, §24 F56), independent of this branch. Session identity resolved correctly on every one of those
  requests (`session key source: header:x-session-affinity`). Not retried further (AGENTS.md rule 1).
- **Check 2 — two pi sessions, same opener, two temp dirs → two conversations, each answers from its own: PASS.**
  Opener "Remember the secret word FALCON. Reply with only: OK." Session 1 → conversation `230a7374b36af0d3`
  (`header:x-session-affinity`, `Final response: OK.`); session 2, same prompt, a different isolated HOME so a
  different `x-session-affinity`, → conversation `8edd5473668813d5` (`header:x-session-affinity`,
  `Final response: OK.`). Session 1's `pi -c` follow-up recalled `FALCON` with no new "New conversation" line —
  it continued session 1 as a delta, answering from session 1's own thread.
- **Check 3 — restart the proxy, continue one session → new conversation, whole-history replay: PASS.**
  Opener "Remember the secret word OSPREY…" → conversation `cceaae25fd4edc7b` at "5 active"
  (`header:x-session-affinity`, upstream cid `7c0a0656…`, `Final response: OK.`). After a proxy restart (same
  HOME, the in-memory pool emptied), `pi -c` resolved the **same** key `cceaae25fd4edc7b` now at "0 active",
  a **new** upstream cid `8aa1c8df…`, `isFirst=true` (whole history sent to a fresh M365 conversation), and
  answered `OSPREY` — impossible from an empty pool without the opener being replayed.

So on an entitled account phase 1's conversation identity (two sessions → two conversations, `-c` continues
its own, restart replays the whole history) is confirmed live on `claude-opus-4.8`. The only FAIL (the smoke
test's tool loop) is M365's Disengaged/Apology filter on the opus agent+tool prompt, orthogonal to the header
identity this phase adds.

## Phase 2 step 7b — tool-permission grant + native Opus 4.8 on StreamHub (ato dev agent, 2026-12-21)

Dev agent `T_dc70f270-5b8c-8a90-e663-7ce96ea6f431.copilotHarnessAgent` ("Copilot Harness Dev"), live on the
ato account, HOME=/tmp/m365-ato-home, dev origin on `:4241`.

- **Tool-permission grant automation (step 7b): PASS.** `pnpm harness:grant dev` drove the proxy's Playwright
  login profile (signed in via the existing `driveAzureLogin` steps on a fresh profile), opened Settings → Data
  controls → Tool Permissions → "Copilot Harness Dev", and found **one** permission row: a wildcard
  `* (Copilot Harness)` — labelled for the plugin's `name_for_human`, **not** `Workspace Tools` — with no
  per-tool rows and no group row. Setting it to "Always allow" and reopening read it back as "Always allow"
  (`scope: wildcard`, attempts 1). So the row label is matched by its `*` prefix, not a fixed suffix. The row
  is present **before any chat**, so no priming turn is needed (the task's earlier observation, confirmed).
- **Native Opus 4.8 on StreamHub with tools granted: empty turn, no MCP callback (F71 reconfirmed).** With the
  `*` row on "Always allow", one pi prompt (`claude-opus-4.8`, tools read/write/bash, `M365_TRANSPORT=streamhub`,
  "run `echo <marker> > sentinel.txt` then reply DONE") opened a native turn each retry. Every turn:
  `runNative` → StreamHub `chat_request` with `threadLevelGptId` set → one `Progress` frame → `request_end`
  `{category: Success}` → `WS closed, answer length: 0`. **Zero `/mcp` requests** (no `server/discover`,
  `tools/list`, `tools/call`), no `ConfirmationCard`. 4 fresh conversations (`a7fba67f`, `5c655fc6`, `d9c5e454`,
  `cc30e076`), all identical. The sentinel file was never created. This reproduces the native-mcp-tool-loss
  finding that **FluxV4 does not rescue Opus 4.8 on StreamHub, which needs Chathub for native MCP**; the
  phase-2 path is StreamHub-only, so Opus native MCP is not usable on it yet.
- **Empty-turn fix verified live.** The empty `Success` is no longer a silent empty answer: the proxy returns
  `502 upstream_empty_response` (streamed as the error text for pi's agent user-agent), the same shape the
  prompt path returns for an empty upstream reply. pi printed
  `M365 Copilot returned an empty response — likely a content filter, an invalid agent/session, or a transient
  upstream error.`
- No Disengaged/Apology wording on these native turns (the earlier agent+tool Disengaged was the prompt path).
  Stopped after the one prompt per the "report frames, no retry loops" rule.

## 79. Dec 22 2026 — native MCP per model on StreamHub (proxy logs, no new turns)

**Question.** Native tool calling was first verified on Chathub, where it needs no per-model setting
(docs/native-mcp.md, *Live verification*). On StreamHub, which models make native tool calls (an HTTP
`tools/call` to `/mcp`), on a conversation's first turn and on later turns, and what does each model need?

**Method.** Read from the 15 per-profile logs of the multi-process build (`~/.config/opencode-m365/profiles/*/debug.log`,
Dec 15–21) and the single-process log (`debug.log`, Dec 22). A native turn is a `[model] run:` / `runNative:` line with
a declarative agent; its transport is the next `Routing:` line; a turn "has calls" when a `tools/call … parked` line
names its CID before the CID's next turn. A turn that needed no tool counts as a miss, so the rates are lower bounds.
The settings were rolled out by date, not logged per turn: FluxV4 per model from Dec 20 (F71.24), the direct-call
hint from Dec 21 (F71.25).

### F229 — on StreamHub, a first turn makes native calls on every model tested 🟢

Opus 4.8 14 of 18 first turns and GPT-6.1 Sol 6 of 6 (Dec 22, per-profile logs); Opus 5.5 11 of 12 conversations
(single-process log, Dec 22), up to 19–20 calls in one turn, consistent with F71.27's 20-call cap. The Dec 21 step-7b
empty Opus 4.8 turns (above) predate the direct-call hint.

### F230 — later turns need a per-model setting 🟡 (lower bounds; see the caveat)

StreamHub turns after the first (turn ≥ 1) with at least one parked call:

| Model | Before the setting | With it | Setting |
|---|---|---|---|
| Opus 4.8 included | 38/84 (Dec 15–20) | 255/269 Dec 21, 80/81 Dec 22 | direct-call hint |
| Opus 5.5 paid | 10/25 | 97/143 Dec 21, 70/80 Dec 22 | direct-call hint |
| GPT-6 Sol included | 0/26 (to Dec 19) | 19/22 (Dec 20) | FluxV4 |
| GPT-6.1 Sol included | 0/9 (Dec 20) | 3/8 (Dec 21) | FluxV4 |
| GPT-6.2 Sol included | — | 2/5 (Dec 20) | FluxV4 |
| Sonnet 5.5 paid | — | 6/6, no setting | neither |
| Sonnet 4.6 included | — | 7/17, no setting | neither (FluxV4 → `InternalError`, F71.24) |

**Caveat.** A turn ≥ 1 can be an omp composer prediction that reached the main conversation (no aux rules file was
installed): every Opus 5.5 turn 1 in the single-process log on Dec 22 was one (10 of 10). A prediction needs no tool,
so a low count is not evidence against a setting. The per-profile counts were not re-split this way.

The shipped settings follow this table (`config/native-models.json`, `streamhub` overlay): FluxV4 for the three GPT
Sol models, the direct-call hint for both Opus models, nothing for the Sonnets. The hint's current wording
(`475bb76`) is shorter than F71.25's and doesn't list the tool names; Opus 5.5 later turns made calls with it in use
on Dec 22–23. Not A/B'd.

### F231 — StreamHub turns rarely carry `throttling.metering` 🟢

4 StreamHub turns carried it, all `Claude_Opus` (Dec 22); no other StreamHub tone did, in about 600 turns. Treat
StreamHub as unmetered for accounting: a profile used over StreamHub keeps its last Chathub reading.

### Open

- **GPT-6.3 Astra.** Real Astra is served only on the paid scenario and is billed in Copilot credits; on the included
  scenario the tone is a downgraded model that doesn't reason (docs/m365-copilot-api.md; hypotheses §70, §73 F212). Its
  StreamHub later turns made no calls (0/49), but that count includes prediction turns. No setting shipped.
- **`claude-fable-5.1`** (0/6 later turns, before the hint): no setting, too few turns.
- **`claude-auto`**: a first turn calls tools on StreamHub (1/1 with `read`, hypotheses §80 F234), and its native
  turns lowered no Opus allowance. Later turns: untested. No setting.

## 82. Dec 24 2026 — `Claude_Auto` thinking/effort RE and live tool-loss root cause

**Question.** Can `Claude_Auto`'s reasoning effort on StreamHub (`OfficeWebPaidCopilot`) be raised through any
wire knob? And why do native tool calls still fail with `"NO CONTENT AVAILABLE"` after `M365_TOOL_PROFILE_NONE_FREE=wait`?

### Web client JS inspection (`midgard/versionless-v2`, 0 turns)
`scripts/webclient-js-grep.mjs` against `copilot.cloud.microsoft` (`scripts/webclient-js-out/2026-12-24T13-00-17-541Z`,
`2026-12-24T13-01-46-077Z`) confirmed:
- The `effortLevels` validator accepts `["low", "medium", "high", "xhigh", "max"]` (plus UI label `adaptive`).
- The request builder sends `tone`, `thinkingLevel`, `fastModeLevel`, `optionsSets` (`sydneyOptionsSets`),
  `variants`, `options`, `extraExtensionParameters`, and `streamingMode` (`ConciseV2` / `ConciseWithPadding`).
- An unmapped tone `Claude_Container` exists in `main.c4ddf74d.js`; a UI helper maps `Claude_Container` → `Claude_Opus`.

### F239 — `Claude_Container` is a metered `Claude_Opus` alias on StreamHub 🟢 (n=1)
On `testuser1` (Opus `40/65` before), one StreamHub `OfficeWebPaidCopilot` self-ID turn on `Claude_Container`
answered `"I'm Microsoft Copilot, built on Claude Opus 5.5, and my knowledge is reliable up to June 2026."`
(7.1 s, 0 CoT). A subsequent `scripts/metering.mjs` read on `service 1.0.03642.75780` showed Opus `39/64`
(`−1 / −1`). Do not map it as an unmetered route.

### F240 — `thinkingLevel` (`low`/`max`/`adaptive`) and `fastModeLevel` (`fast`/`standard`) are ignored on `Claude_Auto` 🟢
- `269` 5-digit counting puzzle (`testuser10000`, StreamHub, `OfficeWebPaidCopilot`, 20 s gap):
  - `default` (n=1): 25.8 s / 2,170 CoT ch (`269` ✓)
  - `thinkingLevel=low` (n=2): 25.6 s / 2,288 ch (`269` ✓), 27.1 s / 2,453 ch (`269` ✓)
  - `thinkingLevel=max` (n=2): 38.4 s / 2,689 ch (`269` ✓), 24.6 s / 1,952 ch (`269` ✓)
  - `fastModeLevel=fast` (n=2): 25.3 s / 2,259 ch (`265` ✗), 27.4 s / 2,436 ch (`269` ✓)
  - `fastModeLevel=standard` (n=2): 38.8 s / 3,156 ch (`269` ✓), 25.4 s / 1,951 ch (`269` ✓)
  - weak `"think deeply"` cue (n=1): 27.9 s / 2,267 ch (`269` ✓)
- `1802` 6-digit puzzle (`testuser1`, 240 s timeout): `baseline` timed out at 11,133 CoT ch / 85 updates;
  `thinkingLevel=adaptive` timed out at 11,332 CoT ch / 82 updates.
- Other wire arms on the non-ceiling `173` puzzle (`testuser10`, n=1 each, all wrong):
  `officeweb+agent=web` (29.7 s / 2,331 ch, `174`), `feature.enableFluxV4` + `enterprise_flux_work`
  (37.0 s / 2,971 ch, `172`), `nosearchall` + `enterprise_flux_web` (32.6 s / 3,325 ch, `174`),
  `gpts: []` (34.7 s / 2,934 ch, `175`).

### F241 — `ConciseWithPadding` and structured verification demand raise `Claude_Auto` thinking 🟡 (n=3 paired)
Non-ceiling 5-digit puzzle (`173`): `r0` on `testuser10`, interleaved reversed-order `r1`/`r2` on idle
`testuser10002` (15 s gap). `testuser10002` Opus stayed `40/56` after all 6 turns; `testuser10000` stayed
`40/66` after 10 turns (`service 1.0.03642.75780`).

| Arm | `firstTextMs` (r0 / r1 / r2) | Mean | CoT chars (r0 / r1 / r2) | Mean | Updates | Accuracy |
|---|---|---:|---|---:|---:|---:|
| `baseline` (`ConciseV2`) | 35.0 / 33.3 / 27.7 s | 32.0 s | 2,845 / 2,540 / 2,228 | 2,538 ch | 20.7 | 2/3 |
| `ConciseWithPadding` | 39.4 / 36.6 / 32.2 s | 36.1 s (+13%) | 3,624 / 3,092 / 2,497 | 3,071 ch (+21%) | 23.7 | 2/3 |
| `scratchpad+doublecheck` | 46.8 / 40.8 / 41.3 s | 43.0 s (+34%) | 4,087 / 3,426 / 3,050 | 3,521 ch (+39%) | 30.0 | 3/3 |

- **`ConciseWithPadding`** beat `ConciseV2` in 3/3 paired rounds on both pre-text latency and CoT chars
  (sign test p = 0.25; accuracy tied 2/3). Exposed via `M365_STREAMHUB_STREAMING_MODE` (default `ConciseV2`),
  enabled in `prod.env` and `dev.env`.
- **`scratchpad+doublecheck`** (explicit structured table + independent cross-check) beat `baseline` in 3/3
  paired rounds (+34% pre-text time, +39% CoT chars) and scored 3/3 vs 4/10 across all `"only the final integer"`
  arms. Consistent with server-side adaptive thinking scaling with visible verification demand.

### F242 — Live tool loss is the 20-call turn-0 cap vs `M365_NATIVE_TURN_CALL_LIMIT` defaulting to `99` 🟢
Live `~/.config/opencode-m365/debug.log` (87 `native turn end` lines on Dec 24, with `M365_TOOL_PROFILE_NONE_FREE=wait` active)
and frame dumps (`50655492`, `cb47a91f`, `8c93ccf0`) showed:
- **Every `claude-auto` turn 0 (`tools/list=1`) that ran long hit a hard cap at exactly 20 tool calls:**
  `042d4387`, `a5d88ad4` (turn 0), `7b8f089b`, `17b9e2dc`, `3adcc4b6`. Call #21 returned `"NO CONTENT AVAILABLE"`
  inside M365 without an `Action3P` frame or `/mcp` request (seen verbatim in `ChainOfThoughtSummary` right after
  the 20th `Action3P` in `50655492`, `cb47a91f`, `8c93ccf0`).
- **Turn ≥ 1 (`tools/list=0`) did NOT hit the 20-call cap:** `a5d88ad4` turn 1 completed 48 calls, and
  `3adcc4b6` turn 1 immediately executed 21 more `Action3P` calls after turn 0 ended (`50655492`).
- `gpt-6.2-sol` turn 0 (`e00f7412`) completed 26 calls with no 20-call cap.
- `nativeTurnCallLimit()` in `packages/proxy-lib/src/native-mcp.ts` defaults to **`99`** (assuming the Chathub/Dec 23
  100-call cap), so rollover never fires before `claude-auto` turn 0 hits call #21. (`docs/native-mcp.md` documents
  both 100 and 20.)
- **Secondary log/diagnostic noise in `debug.log`:**
  1. `a5d88ad4` turn 1 logged `outcome=cancel tools/call=0 m365ToolFrames=48 completedCalls=48 verdict=calls-never-reached-mcp`
     because `makeOnAbort` calls `bridge.forget(cid)` (deleting `traffic`) before `nativeSseResponse` calls `logEnd()`.
  2. `MISSING_TOOL_TEXT` in `resolve-trace.ts` false-positived on replies quoting `"NO CONTENT AVAILABLE"` while
     debugging tool loss (`c3260033`, `f628570f`, `1629d6df`).
  3. Unowned `/mcp` callbacks (`5ac1dcb1`, `1554444b` at 13:14Z; stale `get_weather`/`submit_and_exit` at 11:44Z)
     hit the bridge with no matching `New session` in this process, returning `tools=0` / `unknown conversation`.

## 83. Dec 24 2026 — does `ConciseWithPadding` or the continuation hint make `claude-auto` more thorough? (native MCP, dev :4241)

**Question.** F241 found `ConciseWithPadding` raises `Claude_Auto`'s thinking on a puzzle. Do it and the
later-turn continuation hint (aa83c07) make it more thorough on multi-turn tool work?

**Design.** 2×2: `continuationHint` on/off (`M365_NATIVE_MODELS_FILE` overlay for `claude-auto`) ×
`M365_STREAMHUB_STREAMING_MODE` `ConciseV2` / `ConciseWithPadding`. 5 rounds, arm order rotated (reversed on odd
rounds), 20 OMP RPC sessions (`m365-dev4241`, `testuser10005`), each a fresh :4241, a fresh fixture repo and three
prompts in one thread: fix a failing test (hidden check on more prices), add `--min-qty N`, rename `total_value`
everywhere. No prompt asks for tests to be run. 60 native turns, 150 s between sessions. The proxy logs confirm
`streamingMode` per arm on every `chat_request` and `continuationHint=on|off` on every later turn.
Driver `scripts/experiments/thoroughness_study.py`, fixture `thoroughness_fixture.py`, table
`thoroughness_analyze.py`, data `scripts/experiments/out/thoroughness/`.

### F243 — Neither lever moves `claude-auto`'s thoroughness on this task 🟡 (n=15 turns per arm)

| Hint | streamingMode | Turns | Calls/turn (all / T1 / later) | Reads before 1st edit | Checked after last edit | Correct | Give-ups | Cap-20 turns |
|---|---|---:|---|---:|---:|---:|---:|---:|
| off | ConciseV2 | 15 | 4.00 / 5.80 / 3.10 | 1.13 | 9/15 | 15/15 | 0 | 0 |
| off | ConciseWithPadding | 15 | 3.80 / 5.80 / 2.80 | 0.93 | 8/15 | 15/15 | 0 | 0 |
| on | ConciseV2 | 15 | 4.20 / 6.20 / 3.20 | 1.27 | 10/15 | 15/15 | 0 | 0 |
| on | ConciseWithPadding | 15 | 3.93 / 5.80 / 3.00 | 0.93 | 10/15 | 15/15 | 0 | 0 |

- **Correctness is at the ceiling:** 60/60 turns pass every check, including the hidden prices, so this task can't
  separate the arms on correctness. No give-ups, no lost tools, no 20-call cap (the most calls in a turn was 7).
- **Continuation hint:** checks after the last edit 20/30 on vs 17/30 off; later-turn calls 3.10 vs 2.95. Small,
  same direction in both modes, within noise (Fisher p ≈ 0.6).
- **`ConciseWithPadding`:** no gain, if anything slightly fewer calls (3.87 vs 4.10 per turn) and reads before the
  first edit (0.93 vs 1.20); checks 18/30 vs 19/30. F241's extra thinking doesn't turn into more tool work here.
- **What drives checking is the prompt, not the lever:** a test run after the edit on 20/20 failing-test turns, 13/20
  CLI turns, 4/20 rename turns, in every arm alike.
- Opus allowance 40/61 before, after round 3 and after: `claude-auto` StreamHub turns again lowered nothing (F232).

**Verdict.** Keep both as they are (they don't hurt), but don't expect thoroughness from them. A harder task with
room to fail (or one that leaves verification optional on every turn) is needed to show an effect, if there is one.
