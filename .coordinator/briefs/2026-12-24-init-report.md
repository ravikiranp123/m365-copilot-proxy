m365-coordinator initialised (term_98cb1aae-36da-4975-8a15-1897f1b020bc).

State
- Single worktree, main checkout on staging = fork/staging = 7d4434a. main = origin/main = ae09c05.
- Last unit run on 7d4434a: 1995 pass, 0 fail.
- .coordinator/ (RULES.md, project.md, decisions.md, briefs/) and BOARD.md committed on staging as chore(coordinator): initialise. Not pushed.
- RULES.md includes: upstream PR branches start from main, never staging.
- Uncommitted resolve() debug lines in packages/proxy-lib/src/handler.ts left as is, not in the commit (backup /tmp/resolve-debug-lines.patch).

Open
1. Tools-not-found: after a proxy restart every turn misses SessionPool.resolve (handler.ts ~446-452) and starts a fresh M365 conversation; M365 sometimes skips tools/list there.
2. Debug lines stay uncommitted until 1 is resolved.

Proposed next step
- Approve pushing the coordinator commit to fork/staging. Then, for item 1: restart the proxy with the debug lines, reproduce with one OMP session across a restart, read which resolve() state rejects the continuation, and propose a fix plus regression test (text turn, aux request, next turn) in a worktree off staging. Restarting the proxy and sending turns spends M365 turns, so it needs approval.

Waiting for approval.
