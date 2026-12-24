# None-free tool-profile reproduction (2026-12-24)

What happens when a native tool request finds every profile bound to another harness's tool list:
`M365_TOOL_PROFILE_NONE_FREE=share` (the default) compared with `wait` (commit 772f682).

## Setup

- Proxy on :4241 from this branch. Isolated home `/tmp/m365-dev-home-nf`, `M365_PROFILES=1`, one profile
  `dev` (the dev account, with the dev native agent). The pool has exactly one native profile.
- Model `claude-auto`. Driver: `scripts/experiments/nonefree_repro.py <tag> <share|wait> 2`.
- Harness A has tools `bash(command)` and `read(path)` (tool profile `tp_a72cc6a1`). Harness B has
  `shell(command)` and `text_editor(path, command)` (`tp_96c63efc`).
- Each round: A task 1, B's task starts 5 s later, A task 2 starts 3 s after B (while B is in flight),
  then A task 3. Rounds are 6 minutes apart. Each tool result carries a fresh nonce, so a task counts as
  served only when its nonce is in the final answer.
- Runs: share 10:24:06–10:32:09Z, wait 10:33:10–10:42:29Z. No throttle (`Throttled`, `PerUserThrottled`,
  `OutOfCredits`) and no M365 429 in either run. CoT-marker turns: 0 in both.

## Results

| Mode | Round | A: nonce in answer | B outcome | Not-in-catalog names (conversation) |
|---|---|---|---|---|
| share | 1 | 3/3 | 200, ran on `dev` (none-free), no tool call, answered that it couldn't run the command | `bash` (B's) |
| share | 2 | 2/3 (A 2.1 missed) | same as round 1 | `shell` ×2 (A's, task 2.1); `bash` (B's) |
| wait | 1 | 2/3 (A 1.1 missed) | 429 `tool_profile_busy`, Retry-After 248, after 60.0 s | `shell` (A's, task 1.1) |
| wait | 2 | 3/3 | 429 `tool_profile_busy`, Retry-After 248, after 60.0 s | none |

Totals: share mode had 5 of 6 A tasks served and 4 not-in-catalog calls. Wait mode had 5 of 6 A tasks
served and 1 not-in-catalog call. Every not-in-catalog call is a name from the other harness's list.

### Routing lines

share:

```
10:24:06.738Z tool-profile tp_a72cc6a1 → dev (claimed)
10:24:26.725Z tool-profile tp_96c63efc → dev (none-free)
10:24:34.080Z tools/call cid=e9aa4e07… name=bash → not in catalog        (B's conversation)
10:31:03.287Z tool-profile tp_a72cc6a1 → dev (claimed)
10:31:14.162Z tools/call cid=ba55884a… name=shell → not in catalog       (A's conversation)
10:31:21.588Z tools/call cid=ba55884a… name=shell → not in catalog       (A's conversation)
10:31:33.510Z tool-profile tp_96c63efc → dev (none-free)
10:31:40.715Z tools/call cid=e6aeaa54… name=bash → not in catalog        (B's conversation)
```

wait:

```
10:33:10.811Z tool-profile tp_a72cc6a1 → dev (claimed)
10:33:17.973Z tools/call cid=cf1a73d3… name=shell → not in catalog       (A's conversation)
10:33:34.238Z tool-profile tp_96c63efc → (none-free, waiting)
10:34:34.240Z tool-profile tp_96c63efc → 429 (none-free after 60 s, retry 248 s)
10:40:49.849Z tool-profile tp_a72cc6a1 → dev (claimed)
10:41:09.986Z tool-profile tp_96c63efc → (none-free, waiting)
10:42:09.987Z tool-profile tp_96c63efc → 429 (none-free after 60 s, retry 248 s)
```

`tools/list` returned `tools=2` for each conversation in both runs; every conversation's list matched
its own request's tools.

## Reading

- **Share mode reproduces the mixing.** B's turn ran on A's binding with the `none-free` notice. B's
  conversation then sent A's `bash` to /mcp (not in catalog), and in round 2 A's conversation sent B's
  `shell` (twice) and A 2.1 went unserved. A's turns that ran while B was in flight (A 1.2, A 2.2) were
  served in this run.
- **Wait mode keeps B off the profile.** No B turn ran upstream. B got 429 `tool_profile_busy` with
  Retry-After after the 60 s wait in both rounds. A tasks 1.2 through 2.3 were all served, and none of them
  called a foreign name.
- **The two misses both came after a gap.** Share A 2.1 was 6.6 min after B's last turn, and wait A 1.1
  was 1.6 min after the share run's last B turn (10:31:40Z). Each was the first A turn on a fresh binding,
  and each called `shell`, B's name. So the proxy's bindings were fresh while M365's tool list for the
  agent still looked like B's. Wait A 1.1 was cross-run contamination, with no B turn in the wait run. In
  share A 2.1, B's tool list outlived the 6-minute cooldown, which is longer than the 3–5 minute cache
  documented in docs/native-mcp.md. This is n=2. Neither the fix nor the profile-idle timer controls a
  list that M365 keeps after the proxy frees the binding.

## Unit tests

`env -i PATH="$PATH" HOME="$HOME" pnpm test` on this branch (772f682): 88 test files passed, 1 skipped
(89); 1999 tests passed, 6 skipped (2005).

## Artifacts

`/tmp/m365-dev-live/runs/nonefree-{share,wait}/` (driver.log, proxy.out, result.json); frames in
`/tmp/m365-dev-home-nf/.config/opencode-m365/frames`.
