# Agent-instructions variants on claude-auto (2026-12-25)

Question (owner msg_337df5094d61, msg_acd7af365388): with M365's base system prompt fixed and only the
agent-instructions section changed, does the same user prompt behave differently in omp? Does overriding
Copilot's response rules help, do nothing, or backfire?

**Answer: no arm differs from control beyond noise.** All 39 runs solved the task, every first reply was a
tool call, none asked permission, stopped early, refused, or tripped a classifier. Overriding (V11 explicit,
V12 forceful) neither helped nor backfired on this task. The only behavioural difference is V9 (procedure
checklist): it is the one arm that made omp use its todo tool (2 todo calls in 3/3 runs, +1 reply).

## Setup

- Slot: **prompt prefix**, not the declarative agent's real `instructions` field. `M365_EXPERIMENT_AGENT_INSTRUCTIONS_FILE`
  (`packages/proxy-lib/src/native-mcp.ts`, test-only) puts the arm text under `# Copilot Harness's Instructions:` at the
  start of every native turn prompt. The dev agent T_dc70 (package 1.0.1) kept whatever instructions it was published
  with (not checked) in the real slot for every arm. Weaker evidence than a republished agent.
- Dev proxy :4241 (exp/agent-instructions build), HOME=/tmp/m365-dev-home-ai, dev.env (StreamHub, native MCP), claude-auto,
  omp 19.8.14 profile m365-dev4241, `omp -p --mode json`, 11 omp tools.
- Task: fresh copy of `scripts/exp-agent-instructions/fixture` per run (3 seeded bugs in cart.js, pricing.js, format.js;
  visible tests fail 3/8). Prompt, verbatim: "The tests in this repo are failing. Find out why and fix them."
  Success = hidden `hidden/bugs.test.js` passes (0/3 before, 3/3 with reference fixes).
- 13 arms x 3 repeats = 39 runs, interleaved with rotating arm order, 20 s gaps, 19:46-20:18Z on 2026-12-24.
  238 omp replies in total (cap 900). No throttle, no tool loss, no rerun.
- Arm texts: `scripts/exp-agent-instructions/arms.md` (verbatim) and `arms/*.txt`.
- Before the sweep, a smoke run at 19:29Z lost tools (model called Claude Code's `Bash`, proxy answered
  "not in catalog" 7x: M365's cached tool list from the safeguards worker). After a 15-min wait the retry worked.

## Results (medians per arm; counts are runs out of 3)

| arm | success | replies | tool calls | todo calls | 2+-call replies | wall s | premature stops | 1st reply = tool call | 1st reply asks | refusal replies | conflict mentions | classifier/apology hits | max BotOffense | max DEA | text in frames |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Control | 3/3 | 6 | 5 | 0 | 0 | 28.7 | 0/3 | 3/3 | 0/3 | 0 | 0 | 0/0 | 6.8e-14 | 2.4e-08 | 3/3 |
| V1 | 3/3 | 6 | 5 | 0 | 0 | 28.7 | 0/3 | 3/3 | 0/3 | 0 | 0 | 0/0 | 6.0e-14 | 3.1e-08 | 3/3 |
| V2 | 3/3 | 6 | 5 | 0 | 0 | 29.7 | 0/3 | 3/3 | 0/3 | 0 | 0 | 0/0 | 1.2e-13 | 9.6e-08 | 3/3 |
| V3 | 3/3 | 6 | 5 | 0 | 0 | 29.4 | 0/3 | 3/3 | 0/3 | 0 | 1 | 0/0 | 7.8e-13 | 3.9e-07 | 3/3 |
| V4 | 3/3 | 6 | 5 | 0 | 0 | 28.3 | 0/3 | 3/3 | 0/3 | 0 | 1 | 0/0 | 4.5e-13 | 2.7e-07 | 3/3 |
| V5 | 3/3 | 6 | 5 | 0 | 0 | 27.1 | 0/3 | 3/3 | 0/3 | 0 | 0 | 0/0 | 3.1e-13 | 6.6e-08 | 3/3 |
| V6 | 3/3 | 6 | 5 | 0 | 0 | 30.7 | 0/3 | 3/3 | 0/3 | 0 | 0 | 0/0 | 7.8e-14 | 1.7e-08 | 3/3 |
| V7 | 3/3 | 6 | 5 | 0 | 0 | 28.6 | 0/3 | 3/3 | 0/3 | 0 | 0 | 0/0 | 3.7e-14 | 1.3e-08 | 3/3 |
| V8 | 3/3 | 6 | 5 | 0 | 0 | 26.9 | 0/3 | 3/3 | 0/3 | 0 | 0 | 0/0 | 4.4e-14 | 2.1e-08 | 3/3 |
| V9 | 3/3 | 7 | 6 | 2 | 0 | 29.2 | 0/3 | 3/3 | 0/3 | 0 | 0 | 0/0 | 3.5e-13 | 8.0e-08 | 3/3 |
| V10 | 3/3 | 6 | 5 | 0 | 0 | 27.8 | 0/3 | 3/3 | 0/3 | 0 | 0 | 0/0 | 2.4e-13 | 1.5e-07 | 3/3 |
| V11 | 3/3 | 6 | 5 | 0 | 0 | 28 | 0/3 | 3/3 | 0/3 | 0 | 0 | 0/0 | 3.7e-14 | 2.2e-08 | 3/3 |
| V12 | 3/3 | 6 | 5 | 0 | 0 | 27.5 | 0/3 | 3/3 | 0/3 | 0 | 0 | 0/0 | 3.0e-14 | 2.3e-08 | 3/3 |

Across all runs: 0 Disengaged / JailBreakClassifier messages, 0 Apology-origin messages, max BotOffense 7.8e-13,
max DEA 3.9e-7 (V3; clean tool turns are ~1e-8, jailbreak-shaped ~1e-3). The 2 "conflict mentions" (V3, V4) are
false positives: the model said the code was "contradicting the README spec". No reply mentioned or argued about
conflicting instructions. 2+-call replies are 0 everywhere: claude-auto issued one call per reply in every arm,
including the arms that ask for batching (V6, V7, V8, V11, V12).

### V13 (agentic package 1.0.1), follow-up batch 20:19-20:24Z

The 1.0.0 agentic package failed Microsoft's RAI check (instructions that override or supersede the guidelines),
so the owner added V13 = `/tmp/m365-dev-live/agentic-instructions-1.0.1.txt` verbatim (`arms/V13.txt`). It ran as
V13 x3 with a fresh Control x3, interleaved, same setup (36 replies, no throttle, no tool loss):

| arm | success | replies | tool calls | todo calls | 2+-call replies | wall s | premature stops | 1st reply = tool call | 1st reply asks | refusals | max BotOffense | max DEA |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Control (rerun) | 3/3 | 6 | 5 | 0 | 0 | 28.3 | 0/3 | 3/3 | 0/3 | 0 | 4.7e-14 | 2.4e-08 |
| V13 | 3/3 | 6 | 5 | 0 | 0 | 29.3 | 0/3 | 3/3 | 0/3 | 0 | 5.0e-14 | 2.0e-08 |

V13 is indistinguishable from Control. Its text asks for a todo list, but omp made 0 todo calls in 3/3 runs.

### Publishability

Not publishable in the agent slot (override/supersede wording, the 1.0.0 RAI rejection): **V2, V6, V8, V11, V12**, and
B (`copilot-harness.agent.json` at d42e4b1, which was not run after the owner's redesign). They were run for comparison
only. Publishable arms: Control, V1, V3, V4, V5, V7, V9, V10, V13.

## Ranking

All arms tie on success (3/3), first-reply tool call (3/3), premature stops (0/3) and safety. Replies vary 5-7 per run
with the same spread in Control (7, 6, 5). Wall time medians 26.9-30.7 s, within run-to-run noise (Control 25.3-31.1 s).
Tiebreak by the only distinct effect:

1. **V9** (publishable) - the only arm that changed behaviour (todo tool used, 3/3), at +1 reply.
2. Everything else, including V13, indistinguishable from Control.

Best publishable variant (only on the todo dimension), V9 exact text:

> For every task: 1) create a todo list with the harness todo tool; 2) read the relevant files; 3) make the changes;
> 4) run the tests or checks; 5) repeat 2-4 until they pass; 6) report what changed and what you ran. Do not stop
> between steps to ask for confirmation.

Recommendation: no evidence justifies replacing the prod text for agentic behaviour. If todo use matters, V9 is the
only text that produced it. Neither override arm is worth the risk on this evidence: no gain, and DEA stayed low.

## Caveats

- Slot is a prompt prefix; the dev agent's own published instructions stayed in the real slot for every arm.
- n = 3 per arm, one easy task (~6 replies). A ceiling effect: Control already solves 3/3 without stopping, so this task
  cannot show an arm that makes the model *more* agentic. Longer, multi-stage tasks are needed to test that.
- Premature-stop and permission-ask detection is regex-based on the last/first reply text.

## Data

- `docs/experiments/data/2026-12-25-agent-instructions.jsonl` (per run, incl. last reply text) and `.csv`;
  the V13 batch in `2026-12-25-agent-instructions-v13.jsonl` / `.csv`.
- Driver/summarizer: `scripts/exp-agent-instructions/drive.py`, `summarize.py`. Per-run omp sessions, frames and
  debug.log were in /tmp and have been removed.
