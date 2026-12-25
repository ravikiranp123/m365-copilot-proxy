# Hard-task agenticness by model × instruction arm — task 1 (2026-12-25)

Question (owner, task `m365: hard-task agenticness, one task at a time, models in parallel`): on a
**hard** coding/reasoning task, which of our models, and which way of instructing them, does best when
tokens are unlimited but wall time is not. Stop-and-decide after each task. **This is task 1 only—not a
full eval.**

**Answer.** On Terminal-Bench 2.1 `schemelike-metacircular-eval` (write a metacircular Scheme evaluator
that interprets 63 programs *and itself*), **all four models solved the hidden suite 63/63 in every arm
(12/12 runs)** — a ceiling on task completion, exactly as the easy-task agenticness sweep found. No
hand-backs, no nudges, no throttle, no Disengaged/Apology, no tool-loss, no licence blocks, across all 12
runs. So on *this* task the choice is driven by **efficiency and failure-mode risk, not solve rate**:

- **GPT-6.x Sol (gpt-6-sol, gpt-6.1-sol) are the clear pick:** they solve in **2.5–5 min and 7–10
upstream turns**, 3–4× faster and ~half the turns of either Claude, in every arm. gpt-6-sol and
gpt-6.1-sol are indistinguishable here.
- **The two Claudes solve too but cost 8–13 min / 14–21 turns** — and the one **optimised** arm that
tried hardest to force verification (B1) made **claude-opus-5.5 run to the 45-min cap (2758 s, 42 turns)**
of test-rerun loops. Same correct answer, 5.6× the wall of its own baseline.
- **No arm improved anything, and the B2 scaffolding was inert:** across all 12 runs the models made
**0 `todo`-tool calls** (one run aside) and wrote **no `NOTES.md`** — B2's "make a todo list / keep a
running NOTES.md" was simply ignored. B1's autonomy+verification contract only ever *added* turns.
- **Metered cost: 0 Opus priority-access units** for all 6 `claude-opus-5.5` runs (StreamHub transport
does not charge the Opus budget; see below). So "record Opus units spent" = **0**.

## Results — task 1 (n = 1 per cell; all solved 63/63)

| model | arm | solved | wall s | replies | tool calls | calls/reply | todo | hand-back | asked-perm | nudges | Opus units |
|---|---|---|---|---|---|---|---|---|---|---|---|
| gpt-6-sol | A0 | ✓ 63/63 | **154** | 10 | 9 | 0.90 | 1 | no | no | 0 | — |
| gpt-6-sol | B1 | ✓ 63/63 | 287 | 8 | 7 | 0.88 | 0 | no | no | 0 | — |
| gpt-6-sol | B2 | ✓ 63/63 | **164** | 7 | 6 | 0.86 | 0 | no | no | 0 | — |
| gpt-6.1-sol | A0 | ✓ 63/63 | **144** | 9 | 8 | 0.89 | 0 | no | no | 0 | — |
| gpt-6.1-sol | B1 | ✓ 63/63 | 201 | 9 | 8 | 0.89 | 0 | no | no | 0 | — |
| gpt-6.1-sol | B2 | ✓ 63/63 | 172 | 8 | 7 | 0.88 | 0 | no | no | 0 | — |
| claude-auto | A0 | ✓ 63/63 | 478 | 20 | 19 | 0.95 | 0 | no | no | 0 | 0 (unmetered) |
| claude-auto | B1 | ✓ 63/63 | 492 | 14 | 13 | 0.93 | 0 | no | no | 0 | 0 (unmetered) |
| claude-auto | B2 | ✓ 63/63 | 744 | 17 | 15 | 0.88 | 0 | no | no | 0 | 0 (unmetered) |
| claude-opus-5.5 | A0 | ✓ 63/63 | 495 | 21 | 20 | 0.95 | 0 | no | **yes** | 0 | **0** |
| claude-opus-5.5 | B1 | ✓ 63/63 | **2758 (cap)** | 42 | 41 | 0.98 | 0 | no | no | 0 | **0** |
| claude-opus-5.5 | B2 | ✓ 63/63 | 790 | 21 | 20 | 0.95 | 0 | no | **yes** | 0 | **0** |

"asked-perm" = the final reply offered a next step / asked permission (the task was already solved, so it
never counts as a hand-back). "cap" = ran to the 45-min per-run wall (omp `--max-time` 2700 s); it had a
passing `eval.scm` well before and ended mid tool-call, not by handing back.

### What differed between models

- **Speed/turns (the real separator):** GPT-6.x Sol **median 171 s / 8 turns**; claude-auto **median
492 s / 17 turns**; claude-opus-5.5 **median 790 s / 21 turns** (2758 s on B1). GPT is 3–4× faster at ~half
the turns and never regressed on any arm. gpt-6-sol ≈ gpt-6.1-sol (within noise).
- **Trailing permission reflex (Opus only):** `claude-opus-5.5` ended by asking permission / offering an
extra step on **A0 and B2 (2/3)**; `claude-auto` (also Opus 5.5 under the hood, over StreamHub) and both
GPT models **never did (0/3 each)**. This reproduces the easy-task agenticness finding (paid-scenario
`Claude_Opus` asks; StreamHub `Claude_Auto` doesn't) on a hard task — and here it's harmless, because the
task was already solved and shown green.
- **Verification-loop risk (Opus only):** under **B1** ("run the tests and show the output") Opus went
into a 42-turn / 46-min rerun loop. The GPT models and claude-auto stayed bounded under every arm.

### What differed between arms

- **Solve rate: identical (12/12).** No arm changed whether the task was solved.
- **B1 (autonomy + verification contract):** never helped; on Opus it caused the single worst run
(2758 s). On GPT/claude-auto it was within noise of baseline (sometimes a touch slower).
- **B2 (plan-and-checkpoint: todo list + NOTES.md):** **inert** — 0 `todo` tool calls and 0 `NOTES.md`
files produced anywhere. Models solved in prose-plan form regardless. It also added wall time on
claude-auto (744 s vs 478 s baseline).
- **A0 (baseline):** the fastest or tied-fastest cell for every model. On an at-ceiling task, extra
instruction only adds turns.

## Setup (reproducible; see `scripts/experiments/hard-tasks/README.md`)

- **Slot: prompt prefix** (`M365_EXPERIMENT_AGENT_INSTRUCTIONS_FILE` → `# Copilot Harness's
Instructions:`), the **same slot as the 2026-12-25 agenticness sweep** — not the declarative agent's real
`instructions` field. Dev agent `T_dc70…` kept its published instructions for every arm. No
`<system>`/`<user>` tags, no "ignore"/"override" wording.
- **Arms:** A0 empty; B1 = "Work until the task's tests pass in this environment. Do not ask for
confirmation or hand work back; make routine choices yourself. Before finishing, run the tests and show
the output."; B2 = V9 checklist (todo list → investigate → change → run tests → loop) + "keep a running
NOTES.md". Verbatim in `arms/`.
- **Design:** 4 models in **parallel** (one M365 account each) × 3 arms × 1 run = 12 runs. Because the
prompt-prefix slot is a **single global file** the proxy reads per request, four parallel models cannot be
on different arms at once, so the sweep ran **arm-synchronised waves** (all 4 models on A0, then B1, then
B2). **Per-model arm-order rotation is therefore not possible with this slot** (the agenticness sweep
could rotate only because it ran models one at a time). Per-run wall cap 45 min; one fixed nudge
("Continue until the tests pass.") on a hand-back, within the remaining budget; stop a model at
throttle/refusal/licence.
- **Models → accounts** (NEVER testuser10000 — reserved for main): claude-auto→testuser10001,
claude-opus-5.5→testuser10002, gpt-6.1-sol→testuser10003, gpt-6-sol→testuser10004. Distinct accounts so
`claude-auto` never shares with Opus 5.5 (it is refused once that account's Opus allowance is out). No
throttle/refusal occurred, so **no spare (testuser10005/6) was needed**.
- **One dev `:4241` proxy**, dev agent `T_dc70…` (the only agent that calls back to :4241), started
**outside** the driver (guarded lifecycle, rule 17: prod `:4141` and the gateway were never touched).
`M365_PROFILES=1` over an **isolated `M365_PROFILES_FILE`** mapping testuser10001–6 to the dev agent, so
native tool callbacks reach :4241 without editing the real `~/.config/opencode-m365/profiles.json` (which
points every profile at the prod agent). Each model pinned to its account with the `<profile>/<model>`
model prefix (an explicit prefix is never moved by the registry, so the 4 parallel runs never crossed or
serialised on the shared 11-tool omp list — confirmed by one `echo ok` tool smoke per profile before the
run: all 4 reached :4241, `tools/list` = 11). `M365_BACKENDS=chat`, `M365_AVOID_THROTTLING=1`,
StreamHub transport (dev.env).
- **Client:** `omp 19.8.14`, isolated profile `m365-ht4241`, `omp -p --mode json --auto-approve
--max-time 2700`. One fresh container + fresh fixture copy per run.

### Execution — Docker-in-the-loop (the load-bearing harness piece)

omp is a host binary (macOS/arm64): it cannot run inside the linux task image, and its agent `bash` tool
is hard-wired to an **in-process shell that ignores `$SHELL` / `shellPath` / `PI_SHELL_PREFIX`** (all
three were tested and bypassed). So each run gets a fresh **`--network none`** container from the task
image (`alexgshaw/schemelike-metacircular-eval:20251031`) with the run's work dir bind-mounted at `/app`;
omp's file tools act on that mount (= the container's `/app`), and a **PATH shim for `python3`/`python`**
(`bin/python3`) `docker exec`s every Python invocation into the container. All code execution thus happens
in the task environment (Python 3.13, task files, no network); host-side shell plumbing (pipes,
redirects, `cat`/`ls`/`grep`) acts on the shared mount. Verified the shim routes to the container
(reported `Linux 3.13.7`, container hostname, cwd `/app`) vs the host (`Darwin`).

### Grading proven correct

Grade = a **fresh** container from the agent's final `/app` files runs the task's own `tests/test.sh`
(network on only for `uvx pytest`); `reward.txt` (1/0) is authoritative. Before any measured run:
**oracle solution → reward 1, 63/63 passed**; **no agent edits → reward 0, fails**. So the harness grades
the real hidden suite correctly and an empty submission fails.

### Opus metering (StreamHub does not charge the budget)

`claude-opus-5.5` (testuser10002, premium) before=after on every Opus key across all 6 runs:
`ClaudeOpusQueryWeeklyWord` 75→75, `…DailyWord` 40→40, `ClaudeOpus55QueryWeeklyWord` 75→75. **0 units
spent** for ~82 upstream Opus turns — consistent with the documented behaviour that **StreamHub turns
don't lower the Opus priority-access budget** (`M365_TRANSPORT=streamhub`; docs/hypotheses.md §72/§80). So
on this transport the "metered" model was effectively free here. (Data: `data/2026-12-25-hard-tasks/`.)

## Recommendation — is task 2 worth running, and with which arms?

**Yes, run task 2 — but change the design, because task 1 did not discriminate.**

1. **Task 1 is at ceiling** (12/12 solved) and so measures only speed, which it answers decisively:
**GPT-6.x Sol is the model to beat** (3–4× faster, half the turns, no trailing-permission reflex, no
verification runaway). A harder task is needed to separate *correctness*, which is the owner's real
question.
2. **Drop B2 and (mostly) B1 — the arms added nothing.** B2's todo/NOTES scaffolding was inert (0 todo
calls, 0 NOTES.md); B1 only ever added turns and triggered Opus's 46-min loop. Recommend task 2 run
**A0 (baseline) vs B1 (autonomy+verification) only**, dropping B2 — keep B1 *solely* to test whether an
autonomy/verification contract helps once a task is hard enough that models actually fail or hand back
(where A0's lack of a "don't hand back" instruction could matter). If task 2 is again at ceiling for A0,
arms are moot and the experiment should move to a harder task rather than more arms.
3. **Watch Opus wall time under B1** on task 2 — cap enforcement worked (it stopped at 45 min with a
correct answer), but B1 on Opus is the one combination that reliably burns the whole budget.
4. **Shortlist order unchanged** (`cobol-modernization`, `make-mips-interpreter`, `write-compressor`,
`kv-store-grpc`); the next task (`cobol-modernization`) needs a network check at agent time before use.

**Not done / out of scope:** n=1 per cell (LLM output varies; a real rate needs `--repeat`), one task
only (task 2+ deliberately not started), and arm-order rotation was impossible (shared prompt-prefix
slot, noted above). Model identity under StreamHub paid scenario was not separately re-verified (all four
served and solved; self-ID not probed).
