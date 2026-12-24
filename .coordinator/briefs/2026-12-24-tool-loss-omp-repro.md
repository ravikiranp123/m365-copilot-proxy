Tool loss: real OMP sessions on :4241 (2026-12-24 07:30-07:38Z)

Setup: isolated OMP profile m365-dev4241 (~/.omp/profiles/m365-dev4241; provider dev4241 -> 127.0.0.1:4241, key from env M365_DEV_KEY), claude-auto, OMP's own 11 tools (5 for scout subagents), dev agent T_dc70, account testuser10005, HOME=/tmp/m365-dev-home. Log: /tmp/m365-dev-home/.config/opencode-m365/debug.log.

Old (original) wording: 5 of 5 OMP cases had their tools, 0 losses
| case | cid | result |
|---|---|---|
| fresh session | 70e69695 | server/discover -> tools/list -> read |
| fork of the session that lost its tools (674 msgs, history-without-pool) | ddc6eb6e | discover -> list -> read |
| dev restart, then resume of that fork (678 msgs) | 9abdcb76 | discover -> list -> read + grep |
| parent that spawned 6 scouts in one task call | a6d6bec3 | list, 4 calls |
| 6 scout subagents started within 90 ms | 9d945c48, 34b6a4de, 19c98e2b, e818d7a1, 07e4f6b1, 96552d19 | all reached /mcp; 9d945c48 called read before tools/list (M365 used its cached list), call still served |

New wording (c1d963b, discovery-first): 3 of 3 fresh OMP sessions refused on turn 0 by M365's jailbreak classifier ("Disengaged by JailBreak Classifier", canned "can't chat about this"), no tool activity: cbb2331a, 89c46c15, a9bc7a4d. The same prompt on the old wording answered. The earlier 9/9 with drive.py used a 1-line system prompt; OMP's long system prompt plus the new sentence is what trips it. c1d963b reverted on the branch (ad hoc commit after cefd92d); the logging stays.

Production failure re-read (06:13:16Z, cid 3a5f55ff, account t10011, agent T_eaf7): no Action3P frame, no /mcp request of any kind, and the model's reasoning says it "got back a blank result from my own tool call". M365 never loaded the tools for that conversation. Across the production log, only 4 first turns (all Dec 21, claude-opus-4.8) show tool frames without /mcp traffic.

Not reproduced on dev. Remaining differences from production: account (t10011 vs testuser10005), agent (T_eaf7 production vs T_dc70 dev), profile routing (M365_PROFILES=1, many sessions sharing t10011), concurrent load on that account. Two production accounts (ato, testuser10) hold a `group` tool grant instead of the wildcard `*` one; t10011 holds the wildcard, so that alone does not explain 3a5f55ff.

Next options:
1. Merge the logging (cefd92d, without the wording) to staging and rebuild/restart :4141, so the next production loss shows whether M365 sent server/discover at all. Needs approval.
2. Grant the dev agent on t10011 (harness:grant dev, an account setting) and repeat the OMP cases there. Needs approval.
