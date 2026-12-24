# m365-copilot-proxy board

## Needs owner
- Fix plan for review blockers B1-B3 (docs/review-2026-12-24.md): sent to top coordinator.
- :4141 restart with M365_NATIVE_REPLAY_DISCOVERY=1, M365_TOOL_PROFILE_NONE_FREE=wait.
- Push of staging code merges to fork/staging.
- Native turns bypass awaitTurnBudget (proposal, not built).

## Blocked
- Drop stash@{0} after restarted :4141 logs rejection reasons.

## In progress
- m365-docs-worker: docs/tool-fixes (m365-wt-docs).

## Done
- Review staging vs fork/main: merged 820389f; 3 blockers confirmed by coordinator; worker cleaned up.
- Tool fixes merged into staging (57e6bd4, f8a8e00).
