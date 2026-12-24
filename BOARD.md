# Board — m365-copilot-proxy

No Orca run or plan open.

| Phase | Branch | State | Notes |
|---|---|---|---|
| Upstream sync | main → staging | done | staging = fork/staging = 7d4434a; main = origin/main = ae09c05 |
| Test fix (entrypoint-cache) | staging | done | 7d4434a; 1995 pass, 0 fail |
| Tools-not-found after restart | staging (uncommitted debug lines) | root cause reported, fix awaiting approval | SessionPool.resolve miss → fresh M365 conversation → tools/list sometimes skipped |

- Main branch: `staging`. Upstream PR branches start from `main`.
- Debug lines in `packages/proxy-lib/src/handler.ts` are intentionally uncommitted.
