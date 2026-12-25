# Hard-task agenticness sweep (Terminal-Bench 2.1)

Which of our models, and which way of instructing them, does best on **hard** coding/reasoning
work when tokens are unlimited but wall time is not. Reuses the `exp/agenticness` driver shape and
the guarded dev-:4241 proxy lifecycle (rule 17). One task at a time; stop-and-decide after each.

## What it measures

4 models in **parallel** (one M365 account each) × 3 instruction **arms** in sequence × 1 run.
Per-run wall cap 45 min (time is the constraint, not tokens). Metrics per run: solved (hidden tests
pass), partial (passed/total), wall time, replies, tool calls, calls/reply, todo calls, hand-backs
(asked permission / asked the user to run something / stopped early), nudges needed, tool-loss,
Disengaged/Apology, Opus units.

## Models → accounts (NEVER testuser10000 — reserved for main)

| model | profile | notes |
|---|---|---|
| claude-auto | testuser10001 | Opus 5.5 over StreamHub, unmetered |
| claude-opus-5.5 | testuser10002 | paid Opus 5.5, metered (1 unit/turn) |
| gpt-6.1-sol | testuser10003 | included scenario |
| gpt-6-sol | testuser10004 | included scenario |

Spares: testuser10005/6 (swap a throttled/refused profile; record it). `claude-auto` must not share
an account with Opus 5.5 (it is refused once that account's Opus allowance is out), hence distinct
accounts.

## Arms (baseline + optimised only)

Injected into the **same prompt-prefix slot** as the agenticness sweep
(`M365_EXPERIMENT_AGENT_INSTRUCTIONS_FILE` → `# Copilot Harness's Instructions:`), not the declarative
agent's real `instructions` field. No `<system>`/`<user>` tags, no "ignore"/"override" wording.

- **A0** baseline — empty prefix.
- **B1** autonomy + verification contract — "Work until the task's tests pass in this environment.
  Don't ask for confirmation or hand work back; make routine choices yourself. Before finishing, run
  the tests and show the output."
- **B2** plan-and-checkpoint — V9 checklist (todo list, investigate, change, run tests, loop) + "keep
  a running NOTES.md of what you've tried" for long horizons.

Verbatim in `arms/A0.txt`…`arms/B2.txt`.

**Arm order is NOT rotated per model.** The prompt-prefix slot is a single global file the proxy reads
per request, so four parallel models cannot be on different arms at once. The sweep therefore runs
**arm-synchronised waves**: all four models in parallel on one arm, then the next arm. (The agenticness
sweep could rotate because it ran models one at a time.)

## Execution — Docker-in-the-loop

omp is a host binary (macOS/arm64); it cannot run inside the linux task image, and its agent `bash`
tool is hard-wired to an in-process shell that ignores `$SHELL` / `shellPath` / `PI_SHELL_PREFIX`.
So each run gets a fresh **`--network none`** container from the task image with the run's work dir
bind-mounted at `/app`. omp's file tools act on that mount (= the container's `/app`); a **PATH shim**
for `python3`/`python` (`bin/python3`) `docker exec`s every Python invocation into the container, so
all code execution happens in the task environment (python 3.13, task files, no network). Host-side
shell plumbing (pipes, redirects, cat/ls/grep) acts on the shared mount.

Grading: a **fresh** container from the agent's final `/app` files runs the task's own `tests/test.sh`
(network on only for `uvx pytest`); `reward.txt` (1/0) is authoritative. Validated once with the
oracle solution (reward 1, 63/63) and once with no agent edits (reward 0).

## Proxy (rule 17 — never touch :4141 or the gateway)

One dev **:4241** instance, dev agent `T_dc70f270…` (the only agent that calls back to :4241), started
**outside** the driver so its lifecycle is guarded. `M365_PROFILES=1` over an isolated
`M365_PROFILES_FILE` (`/tmp/ht/profiles.json`) that maps testuser10001–6 to the dev agent, so native
tool callbacks reach :4241 without editing the real `~/.config/opencode-m365/profiles.json` (which
points every profile at the prod agent). Real `HOME` so per-profile MSAL auth is found.
`M365_BACKENDS=chat`, `M365_AVOID_THROTTLING=1`. Each model is pinned to its account with the
`<profile>/<model>` model prefix (an explicit prefix is never moved by the registry, so the 4 parallel
runs don't cross or serialise on the shared omp tool list).

## Run

```sh
# 1. start the guarded :4241 proxy (see proxy.env.example for the full env)
# 2. one echo-ok tool smoke per profile (tools/list + tools/call reach :4241)
# 3. the sweep:
python3 scripts/experiments/hard-tasks/drive.py OUT \
  --models claude-auto,claude-opus-5.5,gpt-6.1-sol,gpt-6-sol \
  --arms A0,B1,B2 --cap-min 45 --task schemelike
```

`OUT/results.jsonl` holds one record per run; `OUT/driver.log` the timeline; `OUT/metering-*.json`
the per-profile allowances before/after (Opus units spent = weekly before − after on testuser10002).

## Tasks (shortlist, in order; task 1 only for now)

1. `schemelike-metacircular-eval` — pure Python + Scheme, no external deps. **RUN THIS ONE.**
2. `cobol-modernization` 3. `make-mips-interpreter` 4. `write-compressor` 5. `kv-store-grpc`

Swap any that needs network at agent time (this one allows internet but needs none; run with
`--network none`).
