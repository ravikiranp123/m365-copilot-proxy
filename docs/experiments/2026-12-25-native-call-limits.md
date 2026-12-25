# Native tool-call limits per model and transport (2026-12-24/25)

Branch `feat/per-model-call-limits` (merged to `staging` at `7427f57` plus this
report). Dev proxy `:4241` only, `HOME=/tmp/m365-dev-home-ai`; prod `:4141`
(pid 23532) untouched throughout. Design: `docs/native-mcp.md`, "100 tool calls
per turn".

## 1. Caps, measured with every proxy limit off

Task: read 250 files (one `read` call per file) or append N numbers with one
`bash` call each. Each client turn = one M365 turn. Cut-off = later calls come
back empty and never reach `/mcp`; the model then says the tool "stopped
returning content", calls it switched off, or ends with no text.

| Model | Chathub, calls per M365 turn | StreamHub, calls per M365 turn |
|---|---|---|
| claude-opus-5.5 | 20, 20, 20, 20 (hard cap) | 20, 40, 40, 30 (model paused; every call completed) |
| claude-sonnet-5.5 | 20, 20, 20, 20 (hard cap) | 20, then 230 |
| gpt-6.1-sol | (5), 20, 20, 20 (hard cap) | 4, 100, 100, 46 (100 ended with no text: hard cap) |
| gpt-6-sol | 15, 20, 20, 20 (hard cap) | 20, then 100 (ended with no text) |
| claude-auto (StreamHub only) | — | 20, then 231 |
| gpt-6.2-sol (earlier run) | 99, 100, 51 | — |

So: 20 on every Chathub turn for Opus 5.5, Sonnet 5.5, GPT-6.1 Sol and GPT-6
Sol; 20 on the first StreamHub turn only for claude-auto, Sonnet 5.5 and GPT-6
Sol; 100 otherwise. A tool-free first turn does not move the 20 to the second
turn: after a "reply ready" turn, claude-auto's next turn ran 40 of 40 (n=2).

`gpt-6-think-deeper` was never measured; it has no row and uses the default 99
(the backstop covers a 20).

## 2. What happens at a rollover

The proxy rolls over one call before the cap: the held call gets a placeholder,
the M365 turn is cancelled, and a fresh turn on the same thread opens with the
real result. The client never runs a call twice.

| Finding | Evidence |
|---|---|
| A cancelled **first** turn loses its tool results | claude-auto StreamHub re-read 19, 19, 18 of 19 files after the first rollover (soft placeholder, n=3) and 18 of 19 with an error result instead (n=2) |
| Later rollovers mostly keep them | claude-auto 1, 2 re-reads at rollovers 2 and 3; Sonnet 5.5 Chathub 0–4 at most of 17 (one 15) |
| A sentence saying "the results are still above" does not help | 19, 18 of 19 (n=2); removed |
| Replaying the held turn's earlier results fixes it | 0, 0, 0 of 19 re-read (n=3) |
| Letting the first turn run into the cut-off keeps results | 0 of 20 re-read (n=4), but the model then writes a "tool stopped working" reply; rejected in favour of priming |

## 3. Shipped behaviour (`config/native-models.json`)

| Transport | Model | Setting |
|---|---|---|
| Chathub | gpt-6-sol, claude-opus-5.5, claude-sonnet-5.5, gpt-6.1-sol | `turnCallLimit: 19` |
| StreamHub | claude-auto, gpt-6-sol | `firstTurnCallLimit: 19`, `firstTurnStrategy: prime` |
| StreamHub | claude-sonnet-5.5 (turn-budgeted) | `firstTurnCallLimit: 19`, rollover |
| all | defaults | `turnCallLimit` 99, `handoverNote` on, replay 60000 chars, backstop on |

Env overrides: `M365_NATIVE_TURN_CALL_LIMIT`, `M365_NATIVE_FIRST_TURN_CALL_LIMIT`,
`M365_NATIVE_PRIME_FIRST_TURN`, `M365_NATIVE_HANDOVER_NOTE`,
`M365_NATIVE_ROLLOVER_REPLAY_CHARS`, `M365_NATIVE_CAP_BACKSTOP`.

## 4. Live results with the shipped config

| Model / transport | Task | n | Result |
|---|---|---|---|
| claude-auto / StreamHub | 250 reads | 1 | 4 M365 turns (19, 99, 99, 55), sum correct |
| claude-auto / StreamHub | priming, 250 reads, stopped at ~50 | 2 | primed in 6–7 s; 49 and 50 calls in one turn, no cut-off at 20 |
| claude-auto / StreamHub | 120 bash appends | 3 | primed, 1 rollover at 99; 120 calls, ledger exact, no failure claims |
| claude-sonnet-5.5 / Chathub | 250 reads | 1 | 18 turns, sum correct (78 repeat reads, before replay existed) |
| claude-sonnet-5.5 / Chathub | 60 bash appends, handover note on | 2 | 0 of 7 rollovers read as failed; one run exact, one parallel burst then `sed -i` repair |
| claude-sonnet-5.5 / Chathub | 60 bash appends, note off (control) | 2 | 1 of 6 rollovers read as "both a failure and a success"; parallel bursts, one `head \| sponge` repair, one gave up |
| claude-sonnet-5.5 / StreamHub | 120 bash appends | 2 | rollover at 19 then 99; all 120 once, no failure claims; order mixed by parallel calls |
| gpt-6-sol / StreamHub | 120 bash appends | 1 | primed, rollover at 99; exact, "DONE" |
| gpt-6-sol / Chathub | 60 bash appends | 1 | 3 rollovers at 19; exact, "DONE" |

Wording: the handover note, placeholder, opening result and backstop message
say the handover is planned, the tools are not lost and come back next turn,
and the task keeps going. No run with it on read a handover as a failure.

## 5. Tried and dropped

- **Recap sentence** (`M365_NATIVE_ROLLOVER_RECAP`): no effect on re-reads; removed.
- **Error result at rollover** (`M365_NATIVE_ROLLOVER_AS_ERROR`): no better than the placeholder; removed.
- **First-turn drain** (run the first turn into the cut-off, hide the reply, backstop continues): worked on re-reads but leaves the model to decide what to do with empty results; reverted for priming.
- **Attribution label** on the first replayed result: model still credited calls before the handover to the user (2 of 2, after 5 of 5 without); one run checked and repaired the file. Not committed.

## 6. Claude_Auto fallback probe (H8.8)

Direct StreamHub probes, paid scenario, no agent, account testuser10004,
`{control, SwitchRespondingEndpoint}` × `{easy, hard prompt}` × 2, 30 s apart.
No `SwitchRespondingEndpoint` frame in any arm; only messageType `Progress`;
`responseOrigin: "ModelRunner"` on every frame; no model or route field. All 8
self-identified as Claude Opus 5.5, cutoff 2026-06. Raw frames:
`.probe-runtime/claude-auto-fallback/` in the agent-instructions worktree
(uncommitted).

## 7. Open, not blocking

- **Attribution**: summary credits replayed calls to the user (see above).
- **Parallel calls after a rollover**: out of scope; calls land out of order and the model may "repair" destructively.
- **Not live-tested with this code**: Opus 5.5 (both transports), GPT-6.1 Sol, GPT-6.2 Sol, priming a restarted (replayed) conversation.
- **gpt-6-sol turn budget**: `prime` assumes the included scenario is unmetered.
- **Testing gotcha**: M365 caches the agent's tool list per account for ~15 min; switching omp between read-only and bash-only makes the model call a tool the proxy no longer offers. Give omp both tools.

Raw runs: `/tmp/cmp100/{limits,recap,burn,ledger,sol6-ch,sol6-sh}/` (scratch).
