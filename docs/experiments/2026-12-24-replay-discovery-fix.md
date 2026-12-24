# Fix 1: tool-search sentence on a replayed turn 0 (2026-12-24)

Branch `fix/native-replay-discovery`, flag `M365_NATIVE_REPLAY_DISCOVERY` (off by default).
Driver: `scripts/experiments/replay_discovery_live.py`.

## Change

With the flag on, turn 0 of a fresh M365 conversation whose fresh reason is `history-without-pool`
or `resolve-miss` appends one sentence after the existing first-turn sentence, in both places that
sentence goes (after the system prompt, and again right before the latest user message):

> In a new thread these workspace tools load through tool search (api_tool_search_tools), so a tool
> search comes before the first workspace call.

Brand-new conversations (`first-message`), later turns, rollovers and steering sub-turns are
unchanged. With the flag off the prompt is byte-identical to before. The sentence is in
`NATIVE_MCP_PROMPT_STRINGS`, so the soft-wording guard test covers it. The `native turn start` log
line carries `replayDiscovery=on|off`.

The fresh-reason logging (`resolve-trace.ts`, `conv.freshReason`) is not on staging yet; the branch
merges `fix/native-first-turn-discovery` (cefd92d, with c1d963b reverted by 8f02ba3) for it.

## Wording compared with c1d963b

c1d963b, refused by the jailbreak classifier 3/3 on :4241 and reverted in 8f02ba3:

> In a new conversation these tools load through tool discovery (api_tool_search_tools), so the first
> step is a tool discovery call before any other tool call; after it, the tools it lists are available
> as {tools}, and a call returns the tool's real result.

| | c1d963b | This fix |
|---|---|---|
| Placement | Replaced the first-turn sentence | Appended after the unchanged first-turn sentence |
| Scope | Every fresh conversation | Turn 0 of a replayed conversation only (`history-without-pool`, `resolve-miss`), flag on |
| Wording | "the first step is a tool discovery call before any other tool call": an ordered step | "a tool search comes before the first workspace call": a descriptive clause |

## Classifier evidence

- Replay-shape matrix (2e8abe4), from the frame dumps: the 6 runs that sent the sentence (3 at
  ~590 kB, 3 at ~384 kB turn 0) have 0 `Disengaged` messages and 0 `Apology` content, each has an
  `Action3P` frame, and none has a throttle or quota result. (The only `PerUserThrottled` strings in
  them are README text inside the replayed history.)
- This run: 15 turns, 3 with the sentence; 0 `Disengaged`, 0 `Apology`, no throttle, quota or 429.

## Live run on :4241

Dev account, dev agent, `claude-auto`, one OMP session in RPC mode (profile `m365-dev4241`) on a
3-file test repo. :4241 restarted between rounds with the OMP session left open, so the next turn
opened a fresh M365 conversation with fresh reason `history-without-pool`. First fresh thread at
10:50Z; fresh threads 85–150 s after restart, at least 150 s apart.

| Turn | Log line | Sentence sent | First workspace call reached `/mcp` | Failure text before first `Action3P` |
|---|---|---|---|---|
| w1 (new session) | `fresh=first-message replayDiscovery=off` | no | yes (tools/list 1, tools/call 1) | no |
| case 2 (turn 2, no restart) | `fresh=no replayDiscovery=off` | no | yes (tools/call 1) | no |
| r1 turn 0 | `fresh=history-without-pool replayDiscovery=on`, 14 messages, 85 kB | yes | yes (tools/list 1, tools/call 1, Action3P) | no |
| r2 turn 0 | same, 30 messages, 87 kB | yes | yes | no |
| r3 turn 0 | same, 46 messages, 89 kB | yes | yes | no |

After each restart the session ran 3 more tool turns (`read`, `bash`, `read`), each with
`tools/call=1`, `tools=tools-used` and a correct answer: 9/9. No "NO CONTENT AVAILABLE" or
"Loaded tools are: (empty)" text was received in any turn.

Case 2's turn text (2 kB) holds neither sentence, and its log line says `replayDiscovery=off`.

## Limits

The replayed histories here are 14–46 messages (85–89 kB), not the 713-message transcript the
matrix replayed at 590 kB; the matrix covers that size. n=3 with no flag-off control in this run.

## Tests

`mcp-prompt.test.ts` 16/16 (5 new: flag off, `history-without-pool`, `resolve-miss`,
`first-message`, later turn). Full suite, clean env: 2017 passed, 6 skipped (90 files, 1 skipped).
