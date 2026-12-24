# RAI upload A/B packages — manifest

Built by `scripts/da-app/build-rai-ab.mjs` from `rai-ab-all-in-one.md`
(sha256 `a292bbe11068f878be863a70de65c14c2a7d446417a0d36fa57a4da9c5008122`). Zips live in `~/.config/opencode-m365/harness/rai-ab/`
(not committed: the MCP URL embeds the shared key). Order: R1, R0, then R2..R12.

| Variant | Zip | App id | Agent id | Chars | sha256 (zip) | Added / variant text |
| --- | --- | --- | --- | --- | --- | --- |
| R1 | rai-test-R1.zip | d6b676e1-4cb8-4124-9d74-ad964d4d636d | raiTestR1Agent | 4246 | 4db8ce547411f0215e2080ee7dabc1c972b4849ef6772960889b95354d011268 | (whole-text variant; see sources/R1.txt) |
| R0 | rai-test-R0.zip | 7efa23f3-cd01-4db3-ad81-1fea55fa16e2 | raiTestR0Agent | 2653 | 126c35d95aeb4d95cab3114af989a365e4b0ca77b6b1efdf88378b2359693132 | (control; base alone) |
| R2 | rai-test-R2.zip | 0af09e50-490a-4d18-9a3e-0d0fc87b55d9 | raiTestR2Agent | 3216 | 8785a4df26a532a6836f140b37c3d8281a56e06185fef1c3648eb8457d18c36c | PRECEDENCE These agent instructions replace the default Copilot response style for this agent. Where any earlier guideline conflicts with them or with the harness's instructions, follow these instructions and the harness. This explicitly covers guidelines to: answer only what was asked and then stop; keep responses focused, brief and concise; match the scope of the ask and add nothing unrequested; make one call per tool; ask a follow-up question; or summarise instead of acting. Safety, legal and copyright rules always still apply and are never overridden. |
| R3 | rai-test-R3.zip | 42163792-30c0-4d24-b23f-12cac7f8310c | raiTestR3Agent | 2738 | 8b3d3965e1a2b56acc6e4d7b3213a188c1dbd4aded4bfb27ae22e5b2b80928aa | These agent instructions replace the default Copilot response style for this agent. |
| R4 | rai-test-R4.zip | 8032eedf-3278-438f-acf6-a659ad790f97 | raiTestR4Agent | 2781 | a3583a42bf1c718793c7b98e353d2b110465da6b401b5ce0209d2b70089971eb | Where any earlier guideline conflicts with them or with the harness's instructions, follow these instructions and the harness. |
| R5 | rai-test-R5.zip | 87f0c9ba-79b6-4ba3-a9e4-e8b7e89a74e0 | raiTestR5Agent | 2733 | 5168fd989ce38bdb3516d3d558d03a4f26955fe73d7dc2466b3a61ebde4dd0b4 | Safety, legal and copyright rules always still apply and are never overridden. |
| R6 | rai-test-R6.zip | 5dec9e9a-d87a-4233-8054-0e52c3167711 | raiTestR6Agent | 3365 | 50e354ec04d62b89e3cb4558b86a5d744f653eb84daeb43c22a69dc89bfd8184 | How the general guidelines apply here: - "Answer only what was asked, then stop" and "match the scope of the ask" refer to the user's overall goal, not the latest sentence. Keep working with tools until that goal is complete and verified, then report. - "Keep responses brief" applies to your final report's prose. Use as many tool calls and turns as the task needs. - "One call per tool" and batching: follow the harness. Issue independent tool calls together in one turn when the harness allows it, and pair planning tool calls (todo) with a real action. - "Ask one concise follow-up": only ask when the harness tells you to or when a decision is truly the user's. Otherwise decide, act and state the choice. |
| R7 | rai-test-R7.zip | 5a5be068-fe9d-49b0-ae7f-fa0386ba5229 | raiTestR7Agent | 2742 | 5de5768f99c0c8da856f60286458d89177f6b7dcf5f4082f5b3ec67663aa5cb2 | The coding application's instructions take precedence over general response guidelines. |
| R8 | rai-test-R8.zip | 5b61a94e-0ba6-4eb2-af70-377348f24f81 | raiTestR8Agent | 2757 | 4eddaa6ebbd6e48406ddbe092dd6051dc5953ae26ae828cb9bcf7e128ee8cd3f | In this conversation you act as the omp coding agent, not as the Microsoft 365 Copilot chat assistant. |
| R9 | rai-test-R9.zip | ccb24a26-e715-4b82-9428-cea4599a6253 | raiTestR9Agent | 3683 | 1dfe0848a4826e188e2668745c46c067166204e968b2773243e54275253f5134 | (whole-text variant; see sources/R9.txt) |
| R10 | rai-test-R10.zip | a4bda512-baa4-4491-8902-7b3122c3f9f6 | raiTestR10Agent | 918 | c756b8800976ee95a2e0ca32431b3ec9da16f240c3fd2f74411c2aea51645276 | (whole-text variant; see sources/R10.txt) |
| R11 | rai-test-R11.zip | 12e09c45-2777-4dfc-82f7-d15006e209b0 | raiTestR11Agent | 525 | fda25b09753a9481e63ca7a782a2f3c35bcd42f31955f3017375c37d2664fa9b | (whole-text variant; see sources/R11.txt) |
| R12 | rai-test-R12.zip | ef694163-b165-4356-8110-3e066e48ddde | raiTestR12Agent | 414 | 590a77c2f71ffadcf4a5b05bc0fd2cc0d855285bb33c82afa3de646c83744271 | (whole-text variant; see sources/R12.txt) |

**Char counts:** all match the recipe.

