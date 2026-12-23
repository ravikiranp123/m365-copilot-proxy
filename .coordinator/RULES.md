# Rules — m365-copilot-proxy

Shared rules: /Users/ravi/projects/.coordinator/RULES.md (read first; they win over this file).

## Branches and remotes
- `origin` = cramt/m365-copilot-proxy (upstream). Never push to it.
- `fork` = ravikiranp123/m365-copilot-proxy. All pushes go here, and only with approval.
- `main` mirrors `origin/main` (and `fork/main`). Fast-forward only; never commit on it.
- `staging` (`fork/staging`) is the main branch. All own work merges here; `.coordinator/` and
  `BOARD.md` are committed here.
- New work: a worktree branched off `staging`, merged back into `staging`.
- Branches for upstream PRs start from `main`, never from `staging`, so `.coordinator/` and other
  fork-only commits never reach upstream.
- Upstream into staging: fast-forward `main` to `origin/main`, then merge `main` into `staging` in a
  separate worktree; resolve conflicts, run tests, approval before pushing `staging`.
- `experiments/*` and `archive/*`: read only, never merged. Ignore other remotes' branches
  (`bertogim`) and the stashes.

## Tests
- `pnpm build` then `pnpm test` (unit, no network). Never run `pnpm test:live` or bench sweeps
  without approval: they spend M365 quota.

## Live state
- Never commit `config/profiles.json`, `secrets.json` or other live config/keys.
- Do not rewrite live config into a new schema while the running gateway/workers are the old build.
