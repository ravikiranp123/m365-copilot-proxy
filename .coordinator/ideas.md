# Ideas (m365-copilot-proxy coordinator)
One entry per idea, updated in place. Written before replying to the owner about it (shared RULES.md 19).
Fields: id · date · job (one line) · why it might help · state (discussing | exploring | parked | adopted | dropped) · revisit condition · source.

- I-1 · 2026-12-25 · Route native tool lists to different agents on different accounts (accounts × agents simultaneous tool sets) · avoids M365's per-account tool-list cache clash without one account per harness · exploring (worker on feat/tool-profile-agent-slots) · when :4141 can run the new build · owner, this tab, 2026-12-25
- I-2 · 2026-12-25 · Proxy adds instructions so models run more tool calls per turn / survive the first-turn 20-call cap · fewer stalls on long agent turns · exploring (rollover at 99 and per-model call limits merged; first-turn cap seen on claude-auto only) · if the 20-call cap reappears on other models · owner, this tab, 2026-12-24
- I-3 · 2026-12-25 · Per-model instruction tuning for agenticness · get each model to work through tasks unattended · parked: instruction variants moved little; model choice dominated (hard-tasks report) · a new model or a task class where instructions matter · owner, this tab, 2026-12-25
