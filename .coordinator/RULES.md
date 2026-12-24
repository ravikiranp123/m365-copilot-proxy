# Rules — m365-copilot-proxy

Shared rules: /Users/ravi/projects/.coordinator/RULES.md (read first; they win over this file).

## Orca messages
- Act on each message by its type (shared rule 13). A go-ahead or plan change from a
  coordinator is the approval for the steps it names: run them now, including :4241 live
  tests it names, and reply with the results. Don't end the turn asking whether to start.
- Decide per message. Owner prompts in this tab earlier in the session don't turn later Orca
  messages into requests for owner approval, and the reverse holds too.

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

## Dev instance (:4241)
- Live checks run on the dev instance on port 4241 (public origin copilot-harness-dev.ravimakes.com,
  dev agent from `~/.config/opencode-m365/harness/dev.env`). The repo coordinator may build, start,
  stop and restart it at any time without approval.
- Production on :4141 (and the New API route to it) stays untouched unless approved: no rebuild,
  restart or config change there.
- The dev instance runs from a worktree's build with `HOME=/tmp/m365-dev-home` (copies of one account's
  secrets/msal-cache under `.config/opencode-m365`), never the live `~/.config/opencode-m365` that :4141
  uses. `M365_CONFIG_DIR` alone is not enough: log.ts, auth.ts and turn-budget.ts read the home directory.

## Live state
- Never commit `config/profiles.json`, `secrets.json` or other live config/keys.
- Do not rewrite live config into a new schema while the running gateway/workers are the old build.
