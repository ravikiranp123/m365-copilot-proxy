# Board — m365-copilot-proxy

No Orca run or plan open.

| Phase | Branch | State | Notes |
|---|---|---|---|
| Upstream sync | main → staging | done | staging = fork/staging = 7d4434a; main = origin/main = ae09c05 |
| Test fix (entrypoint-cache) | staging | done | 7d4434a; 1995 pass, 0 fail |
| Tools-not-found after restart | staging (uncommitted debug lines) | restart scenario not reproduced 3/3 on :4241; found tool calls under M365-opened cids refused by the proxy; awaiting approval for t10011 run | SessionPool.resolve miss → fresh M365 conversation → tools/list sometimes skipped |
| Replay-shape matrix | exp/replay-shape-matrix | done, report 2e8abe4 (not merged, experiment only) | discovery sentence 6/6 vs 1/6 without; elision no effect; trim confounded |
| Replay discovery (fix 1) | staging (f8a8e00) | merged, built; awaiting :4141 restart approval | M365_NATIVE_REPLAY_DISCOVERY=1 in prod.env |
| Tool backstop (fix 2) | fix/native-tool-backstop | built, 2018 pass, not merged | M365_NATIVE_TOOL_BACKSTOP; exercised in the load test |
| Load test (per-call loss under load) | — | on hold | the 09:40-09:56Z loss was tool-list sharing, not load |
| None-free routing fix | staging (57e6bd4) | merged, built; awaiting :4141 restart approval | M365_TOOL_PROFILE_NONE_FREE=wait in prod.env |

- Main branch: `staging`. Upstream PR branches start from `main`.
- Live checks run on the dev instance :4241; production :4141 is untouched without approval.
- The old debug lines in `packages/proxy-lib/src/handler.ts` are stashed (stash@{0}); cefd92d replaces them.
