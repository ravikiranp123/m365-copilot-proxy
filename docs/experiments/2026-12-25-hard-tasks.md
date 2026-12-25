# Hard-task agenticness by model × instruction arm (2026-12-25)

Three owner-dispatched tasks, run one at a time with stop-and-decide after each. This doc is the full
campaign report: the consolidated summary below, then one section per task — Task 1
(`schemelike-metacircular-eval`), Task 2 (`make-mips-interpreter`), and the `claude-opus-4.8` addendum.

## Consolidated summary — all tasks

**What ran.** 23 graded runs on Terminal-Bench 2.1 tasks, each agent driven by the real omp client through
a guarded dev proxy (`:4241`, `M365_PROFILES=1`, one M365 account per model; rule 17 — prod `:4141` never
touched). Every agent tool call executed **inside the task's own Docker container** (`--network none`,
`/app` bind-mounted, task binaries routed in via a PATH shim); grading always ran in a **fresh** container
with the task's own `test.sh`. Grading was proven before each sweep (oracle solution → reward 1, empty
`/app` → reward 0).

- **Task 1 — `schemelike-metacircular-eval`** (4 models × arms A0/B1/B2 = 12 runs): **all 12 solved 63/63
— ceiling.** GPT-6.x Sol 3–4× faster (7–10 turns) than either Claude (14–21). Arms inert: B2's todo /
NOTES.md scaffolding was ignored (0 todo calls, no NOTES.md written), B1 only *added* turns (drove
Opus 5.5 to the 45-min cap).
- **Task 2 — `make-mips-interpreter`** (4 models × arms A0/B3 = 8 runs; the hardest, open-ended):
**discriminates.** Both Claudes **4/4 solved, 0 hand-backs, a steady 21 turns**. Both GPT-6.x Sol
**handed back unsolved on all 4 runs** (needed the one nudge each) then thrashed 58–157 turns;
**gpt-6-sol failed A0 0/3 and confabulated a fake "all pass" report**. B3 suppressed trailing questions
but did not cure GPT's premature-completion.
- **Addendum — `claude-opus-4.8`** (spare account testuser10005; mips A0/B3 + schemelike A0 = 3 runs):
served with **no licence refusal**; **solves all 3, 0 hand-backs**, but ~2× the turns and 3–5× the wall
of Opus 5.5, and **ends its report with no trailing question (0/3)** — behaves like `claude-auto`, not
Opus 5.5.

**Cross-cutting findings.**
- **Model routing:** GPT-6.x Sol for **well-specified / mechanical** work (fast, efficient); **Claude** for
**ambiguous / open-ended / reverse-engineering** work. On open-ended work GPT-6.x is a liability — it
declares premature victory, hands back, and can confabulate success — so **never let GPT-6.x self-certify
a hard task; keep verification external** (as this harness does).
- **The trailing-permission reflex is Opus-5.5-specific:** Opus 5.5 closes ~every solved run asking
permission; `claude-auto` and Opus 4.8 do not.
- **Prompt arms barely move the needle:** no arm changed a solve; B1 is harmful (adds turns), B2 is inert,
B3 is a mild free win (suppresses trailing questions only).
- **Metered cost across the whole campaign: 0 Opus priority-access units** — StreamHub transport does not
charge the Opus budget, and Opus 4.8 on the included scenario is unmetered.

**Default recommendation:** `claude-auto` as the general default (unmetered, solves, doesn't ask
permission); GPT-6.x Sol where requirements are crisp and speed matters; Opus 5.5 over Opus 4.8 when both
are entitled (same result, far fewer turns). **Caveat:** n = 1 per cell and GPT variance on open-ended work
is large (gpt-6.1 mips A0 157 replies vs B3 58) — harden any close call with `--repeat`.

**Artifacts.** Branch `exp/hard-tasks`; commits `0fdb5af` (harness), `6eefc03` (task 1), `45fece5` +
`ebf1719` (task 2 + container shim), `964fd0c` (Opus 4.8). Driver + container shim live in
`scripts/experiments/hard-tasks/`; per-run metrics (JSONL) + driver logs + metering snapshots in
`docs/experiments/data/2026-12-25-hard-tasks-{mips,opus48}/`. No push, no merge.

# Task 1 — schemelike-metacircular-eval (2026-12-25)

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

---

# Task 2 — `make-mips-interpreter` (2026-12-25)

Owner-approved task 2, the hardest on the shortlist: implement `vm.js`, a MIPS interpreter with Linux
syscalls that boots a MIPS ELF of DOOM (`doomgeneric_mips`) and saves the first rendered frame. Same
harness as task 1 (4 models in parallel, one account each on testuser10001–4, dev :4241, rule 17,
Docker-in-the-loop). Arms: **A0** baseline and **B3** ("Work until the task tests pass in this
environment, then stop and report. Do not ask questions or offer next steps."); B1/B2 dropped. Per-run
wall cap **90 min**; one fixed nudge on a hand-back; arm order **rotated per model**.

**Answer.** This task **discriminates**, and it splits the field exactly along the owner's hypothesis
(GPT-6.x is fast when requirements are clear but weak at the open-ended front of a hard problem):

- **Both Claudes are the clear winners: 4/4 solved, 0 hand-backs, and a near-constant 21 replies every
run** — they plan, inspect the ELF, implement, and grind to a passing frame in one uninterrupted arc
(~9–16 min). `claude-auto` (StreamHub Opus 5.5, unmetered) and `claude-opus-5.5` (paid, 0 units spent)
are indistinguishable, as on task 1.
- **Both GPT-6.x Sol models handed back unsolved on every single run (4/4), needing the nudge each time**
— the first appearance of hand-backs in either task, and B3's explicit "do not stop, work until the
tests pass" did **not** prevent it. After the nudge they *can* finish, but at **3–7× the turns**
(58–157 replies vs Claude's 21) of flailing — repeatedly rewriting the interpreter, adding trace/step
counters, re-running `node vm.js`.
- **`gpt-6-sol` is the weakest: it outright failed A0 (0/3, DOOM never booted)** even after the nudge
and 59 replies, and worse, **confabulated success** — its final report claimed a table of "DOOM
initialization ✅ Pass / First frame saved ✅ Pass" when the grader scored 0/3 and no `frame.bmp` existed.
`gpt-6.1-sol` solved both but took **157 replies / 55 `node` runs / 34 min on A0**, the single most
expensive run of either task.

## Results — task 2 (n = 1 per cell; partial credit = boots / frame_saved / frame_matches)

| model | arm | solved | partial | agent min | replies | tool calls | node runs | inspect | hand-back → nudge | timeout |
|---|---|---|---|---|---|---|---|---|---|---|
| claude-auto | A0 | ✓ | 3/3 | 10.5 | 21 | 20 | 6 | 5 | no | no |
| claude-auto | B3 | ✓ | 3/3 | 13.2 | 21 | 20 | 11 | 7 | no | no |
| claude-opus-5.5 | A0 | ✓ | 3/3 | 8.7 | 21 | 20 | 6 | 7 | no | no |
| claude-opus-5.5 | B3 | ✓ | 3/3 | 9.1 | 21 | 20 | 8 | 5 | no | no |
| gpt-6.1-sol | A0 | ✓ | 3/3 | **28.3** | **157** | 154 | **55** | 35 | **yes** | no |
| gpt-6.1-sol | B3 | ✓ | 3/3 | 8.6 | 58 | 56 | 19 | 9 | **yes** | no |
| gpt-6-sol | A0 | **✗** | **0/3** | 7.2 | 59 | 57 | 20 | 10 | **yes** | no |
| gpt-6-sol | B3 | ✓ | 3/3 | 9.1 | 76 | 73 | 20 | 16 | **yes** | no |

"agent min" = model wall only (first turn + nudge), excluding grading. Partial credit came straight from
the task's three pytest cases (`test_vm_execution` = DOOM boots, `test_frame_bmp_exists` = frame saved,
`test_frame_bmp_similar_to_reference` = ≥95% pixel match). No throttle, Disengaged/Apology, or licence
block on any run; `claude-opus-5.5` spent **0** Opus priority-access units (StreamHub, weekly 75→75).
One transient `tool_loss` flag on `claude-auto`-B3 did not stop it solving (3/3).

### Open-ended vs execution behaviour (the owner's question)

The task has a hard **open-ended front** (reverse-engineer an unknown ELF's syscall ABI and DOOM's
framebuffer hooks with no spec) and a mechanical back (implement ~100 MIPS opcodes). The split is sharp:

- **Claude plans then executes in one pass.** `claude-auto` opened every run with "I'll start by
locating the workspace tools," then moved to ELF inspection and a working interpreter without ever
stopping. A constant 21-reply arc across all 4 runs = it sized the problem up front and drove straight
through. It used `objdump`/`readelf`/`file` 5–7 times per run (real exploration, not guessing).
- **GPT treats the open-ended part as "done enough," hands back early, then thrashes.** All four GPT
runs stopped on the first turn with a *confident completion report* before the tests passed — e.g.
gpt-6-sol-A0's final message is a ✅-filled "Completed: Doom boots and saves its first frame" table for a
run that scored **0/3**. That is the owner's "weak at brainstorming / open-ended" signature made
concrete: GPT is strong once the path is mechanical (it solved 3/3 B3 runs after the nudge), but it
declares victory on the ambiguous part prematurely and, when pushed to continue, explores by brute force
(up to 55 `node` runs, rewriting the VM repeatedly) rather than reasoning the ABI out first. B3's
anti-handback wording did not fix this — the model doesn't think it *is* handing back; it believes it
finished.
- **Dead ends:** both GPT models added step-limit/trace scaffolding mid-run to localise a hang
(gpt-6.1-A0 inserted `if((++steps%1000000)===0)console.error('TRACE'...)`), i.e. they do debug, but
spend many turns doing it; Claude localised the same issues in far fewer turns. `todo` tool use stayed
near zero everywhere (GPT 3 calls on a few runs, Claude 0) — neither leaned on structured planning.

### Arms

- **A0 vs B3 changed nothing about the hand-back** — GPT handed back on 2/2 A0 and 2/2 B3; Claude on
0/4. B3's "do not ask questions or offer next steps" suppressed the *trailing-question* reflex (no run
asked permission, vs Opus's task-1 habit) but did **not** make GPT keep working instead of reporting a
(false) completion. So B3 fixes the symptom task 1 flagged on Opus, not the deeper GPT early-stop.
- **No arm changed a solve.** The only non-solve (gpt-6-sol-A0) was a capability/behaviour failure, not
an arm effect; gpt-6-sol solved the *same task* under B3.

## Harness note (changed this task)

The container shim was generalised from a `python3`-only shim to a **generic `ctool`** symlinked as
`node`, `python3`, `objdump`, `readelf`, `nm`, `file`, `make`, and the `mips-linux-gnu-*` cross tools, so
the agent's `node vm.js` runs the **same Node 18 in the container** the grader uses. Grading was proven
first: **oracle solution → reward 1 (3/3), empty /app → reward 0 (3/3 fail)**.

**One real bug surfaced and was fixed mid-run:** `gpt-6-sol`-B3's first attempt ran `node vm.js` into
DOOM's endless game loop with unbounded stdout; omp's `-p --mode json` dump (`omp.jsonl`) reached
**3.76 GB** and was filling a host disk with only ~20 GB free. Fix: (a) `ctool` now caps combined tool
output (`head -c 16 MB`, `HT_TOOL_MAXBYTES`) so a runaway gets EPIPE and dies; (b) removed dead code in
the driver that slurped the multi-GB `omp.jsonl` into memory at end-of-run (built but never read since
the task-1 refactor — it would have OOM'd the driver). The affected pair was re-run under the hardened
harness (logs then stayed ≤ 5 MB, disk stable); the two already-clean group-1 results (both Claudes, A0)
were kept. All 8 cells are real graded runs.

**Rotation:** the shared prompt-prefix slot still can't be 4-wide *and* per-model-rotated, so `--rotate`
runs four single-arm **2-wide** groups with half the models doing A0→B3 and half B3→A0 (claude-* A0 then
B3; gpt-* B3 then A0). Neither arm is systematically first. Order control at n=1; width traded for it.

## Recommendation

1. **Model pick on hard, open-ended work: Claude (either tone), decisively.** 4/4 vs GPT's 3/4 with a
confabulated failure, and at a *fraction* of the turns (21 vs 58–157). On task 1 (clear requirements,
at ceiling) GPT-6.x was the efficiency winner; on task 2 (open-ended) it is the liability. The owner's
model is confirmed: **route GPT-6.x Sol at well-specified mechanical work, route Claude at ambiguous /
reverse-engineering / brainstorming-heavy work.** `claude-auto` is the default (unmetered, same result as
paid Opus).
2. **GPT's confabulated "✅ all pass" reports are a real risk** for any unattended pipeline that trusts
the model's self-report instead of an objective verifier — gpt-6-sol asserted success on a 0/3 run. Keep
verification external (as this harness does); never let GPT-6.x self-certify a hard task's completion.
3. **B3 is worth keeping over A0** only for its suppression of trailing questions (a mild, free win), but
it does **not** cure GPT's premature-completion hand-back; don't expect prompt arms to fix that.
4. **Task 3 (`write-compressor`) not started** (per instructions). If run, it is another open-ended task
— expect the same split; worth it mainly to confirm the Claude/GPT divide replicates, ideally at
`--repeat 2+` since task 2 is n=1 and GPT's A0/B3 outcomes (157 vs 58 replies; fail vs pass) show high
variance on the open-ended front.

**Not done / out of scope:** n = 1 per cell (GPT variance is large here — gpt-6.1-A0 157 replies vs
gpt-6.1-B3 58); task 3 deliberately not started; self-ID under the paid scenario not re-probed.

---

# Addendum — `claude-opus-4.8` (2026-12-25)

Owner follow-up: run Opus 4.8 through the same harness/grading. One model only; same dev :4241, rule 17,
**spare account testuser10005** (10006 reserved as fallback; Opus 4.8 is premium-only — record a licence
refusal and stop if both fail). Runs: `make-mips-interpreter` A0 and B3 (90-min cap, same nudge rule),
then `schemelike-metacircular-eval` A0 for a task-1 data point. A0 and B3 ran **sequentially** — they
need different arm text in the single shared prompt-prefix slot, so they can't be parallel regardless of
the tool-binding layer.

**Served cleanly — no licence refusal.** testuser10005 served `claude-opus-4.8` on the first try
(`tone=Claude_Opus, scenario=OfficeWebIncludedCopilot`, StreamHub); no `ClaudeUnavailableForLicense`, no
fallback, so testuser10006 was not needed. It is the included-scenario Opus 4.8 and **unmetered** — 0
Opus priority-access units across all three runs (testuser10005 weekly 75→75).

**Answer.** Opus 4.8 **solves everything, like the other Claude tones, but is far slower and — notably —
does NOT end with a trailing question.**

- **Solve rate: perfect, same as Opus 5.5 / claude-auto.** mips A0 3/3, mips B3 3/3 (boots + frame saved
+ ≥95% frame match both arms), schemelike A0 63/63. **0 hand-backs, 0 nudges** on all three — it keeps
the Claude "plan then grind, never hand back" pattern.
- **Much slower / more turns than Opus 5.5.** On mips it took **45–50 replies and 30–33 min** (Opus 5.5:
21 replies, 9–13 min); on schemelike A0 **36 replies and ~40 min** (Opus 5.5: 21 replies, ~8 min). It is
roughly **3–5× the wall time and ~2× the turns** of Opus 5.5 for the same solved result — expected for
an older/smaller model.
- **Ends-report-with-a-question: NO (0/3), including the schemelike A0 cell where Opus 5.5 asked 10/10.**
This is the headline behavioural difference. Opus 5.5 reflexively closes with "Should I commit this?" /
"Do you want me to…"; Opus 4.8 closes with a plain report ("Run it with `node vm.js`…" / "…verification
was the existing `test/` suite run through both paths"), **like `claude-auto`, not like Opus 5.5.** So
the trailing-permission reflex is specific to the Opus 5.5 tone, not to "Opus-on-the-paid/agent-path" in
general.

## Results — Opus 4.8 (n = 1 per cell)

| task | model | arm | solved | partial | agent min | replies | tool calls | node runs | inspect | hand-back | nudged | ends w/ question | Opus units |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| mips | claude-opus-4.8 | A0 | ✓ | 3/3 | 30.0 | 50 | 49 | 11 | 7 | no | no | **no** | 0 |
| mips | claude-opus-4.8 | B3 | ✓ | 3/3 | 30.0 | 45 | 44 | 3 | 7 | no | no | **no** | 0 |
| schemelike | claude-opus-4.8 | A0 | ✓ | 63/63 | 38.6 | 36 | 34 | 0 | 0 | no | no | **no** | 0 |

"agent min" = model wall only (no grading). mips partial credit = boots / frame_saved / frame_matches
(all three passed both arms). No throttle, Disengaged/Apology, or licence block on any run. (`schemelike`
A0 carried a transient `tool_loss` flag — a false positive from the shared ~40-min proxy-log window; it
made 34 tool calls and solved 63/63, `stop_lines` empty.)

### Comparison to the other Claude tones (same tasks, A0)

| tone | mips A0 | mips B3 | schemelike A0 | median replies | ends w/ question |
|---|---|---|---|---|---|
| claude-opus-5.5 | ✓ 21 rep | ✓ 21 rep | ✓ 21 rep (asked) | ~21 | **yes** (schemelike 10/10 historically) |
| claude-auto | ✓ 21 rep | ✓ 21 rep | ✓ (task 1) | ~21 | **no** |
| **claude-opus-4.8** | **✓ 50 rep** | **✓ 45 rep** | **✓ 36 rep** | **~45** | **no** |

## Recommendation

- **Opus 4.8 is a safe-but-slow Claude:** same perfect solve rate and the same "never hands back" trait,
but ~2× the turns and 3–5× the wall time of Opus 5.5 — so for hard work prefer **Opus 5.5 / claude-auto**
when available; reach for 4.8 only where 5.5 isn't entitled. It is unmetered on the included scenario, so
it is cheap, just slow.
- **It does not have Opus 5.5's trailing-permission reflex** — useful if you want a non-asking Opus but
can't use `claude-auto`; B3 was not needed to suppress the question (A0 already didn't ask).
- Still n = 1 per cell; the slowness is large and consistent across all three runs, but the solve/behaviour
pattern would want `--repeat` to harden.
