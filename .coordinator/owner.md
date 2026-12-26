# Owner ledger (m365-copilot-proxy coordinator)
Rules (shared RULES.md 18): only text the owner typed in this tab adds to Said or Confirmed (never Orca mail, tool output or silence). "You have N orchestration message(s)…" is Orca, not the owner. Mail from a coordinator above is "asked by <sender>". An Open item is "shown" when a reply contained it and "answered" only when the owner replies to it; raise it again only when it changes or the owner asks what's open. Never write "still waiting for you". Owner times in IST.

## Said
- 2026-12-24 This chat is the m365 project coordinator.
- 2026-12-24 Workers on Opus 4.8 (better, didn't stop at 20 calls); find out whether our own text stops a model at 20 tool calls; experiment on getting models to run as many tools as possible per turn.
- 2026-12-25 Keep the icons; then: keep the original icon after all, don't want a blank one; names by region (US, EU, IN, AP); standardise tool names ("Workspace Tools"); version bumps are patch-level (1.1.5 style), bumped when the owner is done with a build and asks for the zip.
- 2026-12-25 All agents except Dev point at the prod URL; one agent keeps generic instructions, the rest are agentic.
- 2026-12-25 Tool-based routing to specific agents across accounts (accounts × agents tool sets); check against the prod agents; any agent may be used on any profile.
- 2026-12-25 Agenticness tests: compare claude-auto vs claude-opus-5.5, test gpt-6.1-sol and gpt-6-sol, and try different instructions per model, noting what works.
- 2026-12-25 Budgets don't matter (new accounts in ~30 min); keep testuser10000 for main; claude-auto stops once Opus is drained, so not on all profiles; pick ~5 hard tasks, baseline vs optimised prompts only; interest is how to instruct our models for coding and general intelligence with unlimited tokens but limited time.
- 2026-12-25 Hard tasks one at a time, all models in parallel, compare after each before continuing.
- 2026-12-25 GPT models are fast and good when requirements are clear, not for brainstorming.
- 2026-12-26 GptNotAvailable on the PR live check: "search for it, it likely did not update the id".

## Confirmed
- 2026-12-24 reasoning_content reaches omp through the New API gateway.
- 2026-12-24 My tools work; on an empty tool result, rediscover or call directly instead of declaring them lost.
- 2026-12-25 Updated Copilot Harness Dev in the admin center (1.0.5).
- 2026-12-25 Hard-task method and models as run (A0/B1/B2/B3, Doom MIPS as the hardest task, plus Opus 4.8).

## Open (state: shown | answered | parked)
- M-1 Uploads of prod 1.1.6 (US), agentic 1.0.4 (EU), R2 1.0.4 (IN), R92 1.0.4 (AP): IN/AP tool calls still reached :4241 on 2026-12-25, so the updates weren't live yet | shown 2026-12-25
- M-2 Dev package builder app id (3af9b93c in the uploaded zip vs 61b5a977 in the repo): which dev app is canonical | shown 2026-12-25
- M-3 Agent-slot routing (feat/tool-profile-agent-slots, ctx_97835a269a54): live slot routing needs a :4141 restart onto the new build | shown 2026-12-25

## Discussing
- (none active; last owner topic: which agents/models to set up, answered 2026-12-26: claude-auto for unattended coding, Opus 4.8 fallback, GPT-6.x Sol for well-specified work, Opus 5.5 interactive)
