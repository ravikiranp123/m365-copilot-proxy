# m365-copilot-proxy board
Updated 2026-12-27. Status by pull (shared RULES.md 18); details in project.md.

## Needs a decision
- Empty-response fixes 1-4 (exp/empty-response-rca 796d952): start a test-first worker?
- Merge the empty-response RCA report into staging?
- feat/native-mcp-tools-v2 (3af55d3): push to fork and open the upstream PR?
- :4141 restart onto staging (declined for now).

## Blocked
- none

## In progress
- Agent-slot routing (feat/tool-profile-agent-slots, ctx_97835a269a54): live routing needs :4141 on the new build.

## Done
- staging 54b4133 pushed to fork/staging (bug-fix slices A-F merged).
- Worktrees m365-wt-empty-rca and m365-wt-native-mcp-v2 removed; branches kept.

## Ports
- :4141 prod pid 43053 up; :4241 free.
