# Decisions

- 2026-12-24: `staging` is the main branch; `main` is a fast-forward-only mirror of `origin/main`. Keeps upstream pullable.
- 2026-12-24: `.coordinator/` and `BOARD.md` are committed on `staging`. Fork-only state stays off upstream.
- 2026-12-24: branches for upstream PRs start from `main`, never `staging`. Keeps `.coordinator/` out of upstream PRs.
- 2026-12-24: `resolve()` debug lines in handler.ts stay uncommitted during the tools-not-found investigation. They are diagnostics, not a fix.
- 2026-12-24: tools-not-found investigation covers only missing tool discovery, not tool-policy rejections or single failed calls. Keeps the investigation on the actual bug.
- 2026-12-24: a commit touching only `.coordinator/` and `BOARD.md` may be pushed to `fork/staging` without asking (shared RULES.md rule 9); everything else still needs approval.
