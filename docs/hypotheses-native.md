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

## Re-evaluation from the worker logs (Dec 15–22 2026, no new M365 turns)

Read from the 15 integration-era worker logs (`~/.config/opencode-m365/profiles/*/debug.log`, 278 MB) and the
single-process log (`debug.log`). A native turn is a `[model] run:` / `runNative:` line with a declarative agent;
its transport is the next `Routing:` line; a turn "has calls" when at least one `tools/call parked` line names its
CID before the CID's next turn. Turns that needed no tool count as misses, so the rates are lower bounds. A turn ≥ 1 can also be an omp composer
prediction sent into the main conversation (no aux rules file): on the single-process log every Opus 5.5 turn 1 on
Dec 22 was one (10 of 10), so a low continuation count there is not evidence against a setting. The
hint/variant rollouts are dated, not logged per turn: F71.24's FluxV4 per model from Dec 20, F71.25's direct-call
hint from Dec 21.

**StreamHub continuation turns (turn ≥ 1) with a parked call:**

| Model | Before the setting | With it | Setting |
|---|---|---|---|
| Opus 4.8 included | 38/84 (45%, Dec 15–20) | 255/269 Dec 21, 80/81 Dec 22 | direct-call hint |
| Opus 5.5 paid | 10/25 (40%) | 97/143 Dec 21, 70/80 Dec 22 | direct-call hint |
| GPT-6 Sol included | 0/26 (to Dec 19) | 19/22 (Dec 20) | FluxV4 |
| GPT-6.2 Sol included | — | 2/5 (Dec 20) | FluxV4 |
| GPT-6.1 Sol included | 0/9 (Dec 20) | 3/8 (Dec 21) | FluxV4 |
| GPT-6.3 Astra | 0/49 | not run | none yet (untested) |
| Sonnet 5.5 paid | — | 6/6, no setting | neither |
| Sonnet 4.6 included | — | 7/17, no setting | neither (FluxV4 → `InternalError`, F71.24) |

Turn 0 has calls on every model on StreamHub (e.g. Opus 4.8 14/18 and GPT-6.1 Sol 6/6 on Dec 22).

- **Chathub remains the working native path** (no settings needed). StreamHub also works on the models above, but
  only with each model's setting, and continuation turns are the weak point. Not a replacement for Chathub.
- **Counts here are not clean evidence.** Turn ≥ 1 rows mix in omp composer predictions (see method note), and the
  integration-era per-profile logs were aggregated, not re-parsed with the prediction confound removed.
- **H-N2 "Opus 4.8 native on StreamHub returns an empty turn" — DISPROVED.** The five Dec 21 turns behind it
  predate the hint; with it Opus 4.8 has the highest continuation rate in the table.
- **F71.24 "Opus on StreamHub has no fix; keep it on Chathub" — superseded** by F71.25 (the hint), as above.
- **F71.28 "GPT-6.1 Sol has no tool capability on StreamHub" — DISPROVED.** It calls tools on turn 0 (14 of 18
  turns since Dec 20) and on 3 of 8 continuation turns with FluxV4. Continuation is weak at small n; FluxV4 stays.
- **GPT-6.3 Astra: open.** 0/49 continuation turns without FluxV4 looks like the GPT-6 Sol signature, but the
  count includes prediction turns (above), so it proves nothing. No setting until a three-turn run settles it.
- **The softened continuation hint (`475bb76`) is not shown to fail.** A Dec 22 count of 0 of 8 Opus 5.5 turn-1 calls
  was misread: all 8 were composer predictions, which need no tool. The user sees second-turn tool calls working on
  it, so it stays.
- **StreamHub metering is rare, not absent.** 4 StreamHub turns carried `throttling.metering`, all `Claude_Opus`; no
  other StreamHub tone did in ~600 turns. For accounting, treat StreamHub as unmetered (AGENTS.md §72 stands).
- **GPT-6.3 Astra is a paid-scenario, credit-billed model** (m365-copilot-api.md; hypotheses §70, §73 F212): on the
  included scenario it is a downgraded, non-reasoning model, and on the credit-billed account (ato) its siblings
  `gpt-6.2-astra` / `gpt-6-astra` returned `OutOfCredits` (debug.log, Dec 13). A native setting for it is moot until
  it is served at all. Self-ID label of the downgrade is unresolved: docs record "GPT-6 reasoning; 2025-12", the
  user observed a GPT-5 model.
- **F71.27 "20 tool calls per M365 turn"** — consistent: the single-process log's Opus 5.5 turns stop at 19–20.
- **Open:** `claude-fable-5.1` (0/6 continuation turns on StreamHub, pre-hint) and `claude-auto` have no setting and
  too few turns; Fable is a Claude model and may need the hint.
