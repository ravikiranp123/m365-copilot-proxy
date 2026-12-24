# Board — m365-copilot-proxy

No Orca run or plan open.

| Phase | Branch | State | Notes |
|---|---|---|---|
| Upstream sync | main → staging | done | staging = fork/staging = 7d4434a; main = origin/main = ae09c05 |
| Test fix (entrypoint-cache) | staging | done | 7d4434a; 1995 pass, 0 fail |
| Tools-not-found after restart | staging (uncommitted debug lines) | fix c1d963b + instrumentation cefd92d; 2013 unit pass; :4241 live 9/9 but baseline 6/6 too (not reproduced); awaiting approval | SessionPool.resolve miss → fresh M365 conversation → tools/list sometimes skipped |

- Main branch: `staging`. Upstream PR branches start from `main`.
- Live checks run on the dev instance :4241; production :4141 is untouched without approval.
- Debug lines in `packages/proxy-lib/src/handler.ts` are intentionally uncommitted.
