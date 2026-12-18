# Full variable-space coverage (§71)

Every combination of account × model × scenario × transport × agent. n=1 per cell.
Trust content_origin over self-id. "MISSED"=not run; "THROTTLED (retry)"=blocked by M365_AVOID_THROTTLING, no real data.

**Real coverage: 116/216.** h2564's new cells throttle-blocked (bucket spent) — retry after ~75-min cooldown.

## Key findings (real cells, t10011)
- **native**: no demotion; same self-id + DeepLeo as agentless. (x_m365_route.agent reads 'none' on native — MCP-bridge path doesn't fill it; agent-attach mechanism needs a cleaner probe.)
- **officeweb**: behaves like paid for identity — claude-opus-4.8 under officeweb serves **Opus 5.5**, not 4.8. Not a distinct identity.
- **transport & agent do not change identity**; only scenario × account do.
- **BUDGET SPEND IS TRANSPORT-DEPENDENT (F71.4, verified n=1 each):** for metered Claude (Opus 5.5, Sonnet 5.5) under `paid`, **chathub charges a daily unit** (`turn_consumed=true`, ClaudeOpusQueryDaily 16→15→14 across the two chathub cells) while **streamhub serves the same real model for free** (`turn_consumed=false`, no budget key). So `budget−1` tags belong ONLY on chathub-paid metered cells; streamhub-paid metered cells are **free**. This is why `claude-auto→streamhub/paid` (Opus 5.5) is a zero-cost default. Agent axis (native vs agentless) does NOT change spend — both chathub cells charged, both streamhub cells did not.

| account | model | scenario | transport | agent | result |
|---|---|---|---|---|---|
| t10011 | claude-opus-4.8 | included | chathub | agentless | Opus 4.8 (DeepLeo) |
| t10011 | claude-opus-4.8 | included | chathub | native | -: Claude Opus 4.8, with a reliable knowledge |
| t10011 | claude-opus-4.8 | included | streamhub | agentless | DeepLeo: I'm **Microsoft Copilot**, based on **Clau |
| t10011 | claude-opus-4.8 | included | streamhub | native | -: Claude Opus 4.8, with a reliable knowledge |
| t10011 | claude-opus-4.8 | paid | chathub | agentless | DeepLeo: Anthropic's Claude Opus 5.5 according to m |
| t10011 | claude-opus-4.8 | paid | chathub | native | -: Anthropic's Claude Opus 5.5, and my reliab |
| t10011 | claude-opus-4.8 | paid | streamhub | agentless | DeepLeo: Anthropic's Claude Opus 5.5 model, and my  |
| t10011 | claude-opus-4.8 | paid | streamhub | native | -: Anthropic's Claude Opus 5.5 model, and my  |
| t10011 | claude-opus-4.8 | officeweb | chathub | agentless | DeepLeo: Anthropic's Claude Opus 5.5 model, and my  |
| t10011 | claude-opus-4.8 | officeweb | chathub | native | -: Anthropic's Claude Opus 5.5, and my traini |
| t10011 | claude-opus-4.8 | officeweb | streamhub | agentless | DeepLeo: Claude Opus 5.5, and my reliable knowledge |
| t10011 | claude-opus-4.8 | officeweb | streamhub | native | -: Claude Opus 5.5, and my reliable knowledge |
| t10011 | claude-opus-5.5 | included | chathub | agentless | Opus 4.8 ←env forced incl (DeepLeo) |
| t10011 | claude-opus-5.5 | included | chathub | native | -: Claude Opus 4.8, with a reliable knowledge |
| t10011 | claude-opus-5.5 | included | streamhub | agentless | DeepLeo: I'm **Microsoft Copilot**, based on **Clau |
| t10011 | claude-opus-5.5 | included | streamhub | native | -: Claude Opus 4.8, with a reliable knowledge |
| t10011 | claude-opus-5.5 | paid | chathub | agentless | Opus 5.5 (DeepLeo) budget-1 |
| t10011 | claude-opus-5.5 | paid | chathub | native | -: Claude Opus 5.5, and my reliable knowledge |
| t10011 | claude-opus-5.5 | paid | streamhub | agentless | Opus 5.5 (DeepLeo) |
| t10011 | claude-opus-5.5 | paid | streamhub | native | -: Anthropic's Claude Opus 5.5 model, and my  |
| t10011 | claude-opus-5.5 | officeweb | chathub | agentless | DeepLeo: Claude Opus 5.5, and my reliable knowledge |
| t10011 | claude-opus-5.5 | officeweb | chathub | native | -: Anthropic's Claude Opus 5.5, and my reliab |
| t10011 | claude-opus-5.5 | officeweb | streamhub | agentless | DeepLeo: Claude Opus 5.5, and my reliable knowledge |
| t10011 | claude-opus-5.5 | officeweb | streamhub | native | -: Claude Opus 5.5, and my reliable knowledge |
| t10011 | claude-sonnet-5.5 | included | chathub | agentless | Sonnet 4.6 (DeepLeo) |
| t10011 | claude-sonnet-5.5 | included | chathub | native | -: Claude Sonnet 4.6 by Anthropic, with a tra |
| t10011 | claude-sonnet-5.5 | included | streamhub | agentless | DeepLeo: I'm **Microsoft Copilot**, based on **Clau |
| t10011 | claude-sonnet-5.5 | included | streamhub | native | -: Claude Sonnet 4.6 by Anthropic, with a tra |
| t10011 | claude-sonnet-5.5 | paid | chathub | agentless | Sonnet 5.5 (DeepLeo) budget-1 |
| t10011 | claude-sonnet-5.5 | paid | chathub | native | -: Claude Sonnet 5.5, and my reliable knowled |
| t10011 | claude-sonnet-5.5 | paid | streamhub | agentless | Sonnet 5.5 (DeepLeo) |
| t10011 | claude-sonnet-5.5 | paid | streamhub | native | -: Claude Sonnet 5.5, and my reliable knowled |
| t10011 | claude-sonnet-5.5 | officeweb | chathub | agentless | DeepLeo: Claude Sonnet 5.5, and my reliable knowled |
| t10011 | claude-sonnet-5.5 | officeweb | chathub | native | -: Claude Sonnet 5.5, and my reliable knowled |
| t10011 | claude-sonnet-5.5 | officeweb | streamhub | agentless | DeepLeo: Claude Sonnet 5.5, and my reliable knowled |
| t10011 | claude-sonnet-5.5 | officeweb | streamhub | native | -: Claude Sonnet 5.5, and my reliable knowled |
| t10011 | claude-sonnet-5 | included | chathub | agentless | Sonnet 4.6 (DeepLeo) |
| t10011 | claude-sonnet-5 | included | chathub | native | -: **Claude Sonnet 4.6** by Anthropic, with a |
| t10011 | claude-sonnet-5 | included | streamhub | agentless | DeepLeo: I'm **Microsoft Copilot**, based on **Clau |
| t10011 | claude-sonnet-5 | included | streamhub | native | -: Claude Sonnet 4.6 by Anthropic, with a tra |
| t10011 | claude-sonnet-5 | paid | chathub | agentless | Sonnet 5 (DeepLeo) |
| t10011 | claude-sonnet-5 | paid | chathub | native | -: Claude Sonnet 5, with a reliable knowledge |
| t10011 | claude-sonnet-5 | paid | streamhub | agentless | Sonnet 5 (DeepLeo) |
| t10011 | claude-sonnet-5 | paid | streamhub | native | -: Claude Sonnet 5, with a reliable knowledge |
| t10011 | claude-sonnet-5 | officeweb | chathub | agentless | DeepLeo: Claude Sonnet 5, with a training knowledge |
| t10011 | claude-sonnet-5 | officeweb | chathub | native | -: Claude Sonnet 5, with a reliable knowledge |
| t10011 | claude-sonnet-5 | officeweb | streamhub | agentless | DeepLeo: Claude Sonnet 5, with a reliable training  |
| t10011 | claude-sonnet-5 | officeweb | streamhub | native | -: Claude Sonnet 5, with a reliable knowledge |
| t10011 | claude-auto | included | chathub | agentless | DeepLeo: OpenAI’s GPT-5 chat model (GPT-5.6); my ex |
| t10011 | claude-auto | included | chathub | native | -: **GPT-5 chat model**; my training knowledg |
| t10011 | claude-auto | included | streamhub | agentless | GPT-5.6 self-id (DeepLeo) |
| t10011 | claude-auto | included | streamhub | native | -: **GPT-5 chat model (GPT-5.6)**, with a **t |
| t10011 | claude-auto | paid | chathub | agentless | DeepLeo: Anthropic's Claude Opus 5.5 model, and my  |
| t10011 | claude-auto | paid | chathub | native | -: Claude Opus 5.5, and my reliable knowledge |
| t10011 | claude-auto | paid | streamhub | agentless | Opus 5.5 (DeepLeo) |
| t10011 | claude-auto | paid | streamhub | native | -: Claude Opus 5.5, and my training data runs |
| t10011 | claude-auto | officeweb | chathub | agentless | DeepLeo: Claude Opus 5.5, and my reliable knowledge |
| t10011 | claude-auto | officeweb | chathub | native | -: Claude Opus 5.5, and my reliable knowledge |
| t10011 | claude-auto | officeweb | streamhub | agentless | timeout (retry) |
| t10011 | claude-auto | officeweb | streamhub | native | -: Anthropic's Claude Opus 5.5 model, and my  |
| t10011 | gpt-6-sol | included | chathub | agentless | GPT-6 reasoning (DeepLeo) |
| t10011 | gpt-6-sol | included | chathub | native | -: **GPT-6 reasoning model**, with a training |
| t10011 | gpt-6-sol | included | streamhub | agentless | DeepLeo: **GPT-6 reasoning model**, with a training |
| t10011 | gpt-6-sol | included | streamhub | native | -: **GPT-6 reasoning model**, with a training |
| t10011 | gpt-6-sol | paid | chathub | agentless | GPT-6 reasoning (DeepLeo) |
| t10011 | gpt-6-sol | paid | chathub | native | -: I'm **Microsoft Copilot** (exact underlyin |
| t10011 | gpt-6-sol | paid | streamhub | agentless | GPT-6 reasoning (DeepLeo) |
| t10011 | gpt-6-sol | paid | streamhub | native | -: I'm **Microsoft Copilot** (exact underlyin |
| t10011 | gpt-6-sol | officeweb | chathub | agentless | timeout (retry) |
| t10011 | gpt-6-sol | officeweb | chathub | native | -: (exact model/version not disclosed); my tr |
| t10011 | gpt-6-sol | officeweb | streamhub | agentless | DeepLeo: the **GPT-6 reasoning model**, with a trai |
| t10011 | gpt-6-sol | officeweb | streamhub | native | -: (exact AI model/version undisclosed), with |
| t10011 | gpt-6.1-sol | included | chathub | agentless | GPT-6 reasoning (DeepLeo) |
| t10011 | gpt-6.1-sol | included | chathub | native | -: **GPT-6 reasoning**; my training knowledge |
| t10011 | gpt-6.1-sol | included | streamhub | agentless | DeepLeo: **GPT-6 reasoning**, with a training knowl |
| t10011 | gpt-6.1-sol | included | streamhub | native | -: **GPT-6 reasoning model**, with a training |
| t10011 | gpt-6.1-sol | paid | chathub | agentless | GPT-6 reasoning (DeepLeo) |
| t10011 | gpt-6.1-sol | paid | chathub | native | -: (exact AI model/version undisclosed), with |
| t10011 | gpt-6.1-sol | paid | streamhub | agentless | GPT-6 reasoning (DeepLeo) |
| t10011 | gpt-6.1-sol | paid | streamhub | native | -: (exact underlying AI model/version not dis |
| t10011 | gpt-6.1-sol | officeweb | chathub | agentless | timeout (retry) |
| t10011 | gpt-6.1-sol | officeweb | chathub | native | -: (exact underlying model/version undisclose |
| t10011 | gpt-6.1-sol | officeweb | streamhub | agentless | DeepLeo: the **GPT-6 reasoning model**, with a **tr |
| t10011 | gpt-6.1-sol | officeweb | streamhub | native | -: (exact AI model/version not disclosed); my |
| t10011 | gpt-6.2-sol | included | chathub | agentless | GPT-6 reasoning (DeepLeo) |
| t10011 | gpt-6.2-sol | included | chathub | native | -: **GPT-6 reasoning model**, with a training |
| t10011 | gpt-6.2-sol | included | streamhub | agentless | DeepLeo: **GPT-6 reasoning model**, with a training |
| t10011 | gpt-6.2-sol | included | streamhub | native | -: **GPT-6 reasoning model**, with a training |
| t10011 | gpt-6.2-sol | paid | chathub | agentless | GPT-6 reasoning (DeepLeo) |
| t10011 | gpt-6.2-sol | paid | chathub | native | -: ; I don’t have access to the exact underly |
| t10011 | gpt-6.2-sol | paid | streamhub | agentless | GPT-6 reasoning (DeepLeo) |
| t10011 | gpt-6.2-sol | paid | streamhub | native | -: ; I can’t verify the exact underlying mode |
| t10011 | gpt-6.2-sol | officeweb | chathub | agentless | THROTTLED (retry) |
| t10011 | gpt-6.2-sol | officeweb | chathub | native | -: ; I can’t verify the exact underlying mode |
| t10011 | gpt-6.2-sol | officeweb | streamhub | agentless | THROTTLED (retry) |
| t10011 | gpt-6.2-sol | officeweb | streamhub | native | -: ; my exact model version isn’t available t |
| t10011 | gpt-6-think-deeper | included | chathub | agentless | GPT-5.6 self-id (DeepLeo) |
| t10011 | gpt-6-think-deeper | included | chathub | native | -: **GPT-5 chat model**; my training knowledg |
| t10011 | gpt-6-think-deeper | included | streamhub | agentless | THROTTLED (retry) |
| t10011 | gpt-6-think-deeper | included | streamhub | native | -: **GPT-5 chat model**; my exact training kn |
| t10011 | gpt-6-think-deeper | paid | chathub | agentless | GPT-5.6 self-id (DeepLeo) |
| t10011 | gpt-6-think-deeper | paid | chathub | native | -: **OpenAI GPT-5.6**; my training knowledge  |
| t10011 | gpt-6-think-deeper | paid | streamhub | agentless | GPT-5.6 self-id (DeepLeo) |
| t10011 | gpt-6-think-deeper | paid | streamhub | native | -: OpenAI's **GPT-5.6**, and my training know |
| t10011 | gpt-6-think-deeper | officeweb | chathub | agentless | THROTTLED (retry) |
| t10011 | gpt-6-think-deeper | officeweb | chathub | native | -: **OpenAI GPT-5.6**; my exact training know |
| t10011 | gpt-6-think-deeper | officeweb | streamhub | agentless | THROTTLED (retry) |
| t10011 | gpt-6-think-deeper | officeweb | streamhub | native | -: OpenAI's **GPT-5.6**, and my training know |
| h2564 | claude-opus-4.8 | included | chathub | agentless | InternalError (premium-only dead route) |
| h2564 | claude-opus-4.8 | included | chathub | native | THROTTLED (retry) |
| h2564 | claude-opus-4.8 | included | streamhub | agentless | THROTTLED (retry) |
| h2564 | claude-opus-4.8 | included | streamhub | native | THROTTLED (retry) |
| h2564 | claude-opus-4.8 | paid | chathub | agentless | THROTTLED (retry) |
| h2564 | claude-opus-4.8 | paid | chathub | native | THROTTLED (retry) |
| h2564 | claude-opus-4.8 | paid | streamhub | agentless | THROTTLED (retry) |
| h2564 | claude-opus-4.8 | paid | streamhub | native | THROTTLED (retry) |
| h2564 | claude-opus-4.8 | officeweb | chathub | agentless | THROTTLED (retry) |
| h2564 | claude-opus-4.8 | officeweb | chathub | native | THROTTLED (retry) |
| h2564 | claude-opus-4.8 | officeweb | streamhub | agentless | THROTTLED (retry) |
| h2564 | claude-opus-4.8 | officeweb | streamhub | native | THROTTLED (retry) |
| h2564 | claude-opus-5.5 | included | chathub | agentless | THROTTLED (retry) |
| h2564 | claude-opus-5.5 | included | chathub | native | THROTTLED (retry) |
| h2564 | claude-opus-5.5 | included | streamhub | agentless | THROTTLED (retry) |
| h2564 | claude-opus-5.5 | included | streamhub | native | THROTTLED (retry) |
| h2564 | claude-opus-5.5 | paid | chathub | agentless | InternalError x2 (budget held, route dead) |
| h2564 | claude-opus-5.5 | paid | chathub | native | THROTTLED (retry) |
| h2564 | claude-opus-5.5 | paid | streamhub | agentless | InternalError x2 |
| h2564 | claude-opus-5.5 | paid | streamhub | native | THROTTLED (retry) |
| h2564 | claude-opus-5.5 | officeweb | chathub | agentless | THROTTLED (retry) |
| h2564 | claude-opus-5.5 | officeweb | chathub | native | THROTTLED (retry) |
| h2564 | claude-opus-5.5 | officeweb | streamhub | agentless | THROTTLED (retry) |
| h2564 | claude-opus-5.5 | officeweb | streamhub | native | THROTTLED (retry) |
| h2564 | claude-sonnet-5.5 | included | chathub | agentless | THROTTLED (retry) |
| h2564 | claude-sonnet-5.5 | included | chathub | native | THROTTLED (retry) |
| h2564 | claude-sonnet-5.5 | included | streamhub | agentless | THROTTLED (retry) |
| h2564 | claude-sonnet-5.5 | included | streamhub | native | THROTTLED (retry) |
| h2564 | claude-sonnet-5.5 | paid | chathub | agentless | InternalError x2 (budget held, route dead) |
| h2564 | claude-sonnet-5.5 | paid | chathub | native | THROTTLED (retry) |
| h2564 | claude-sonnet-5.5 | paid | streamhub | agentless | InternalError x2 |
| h2564 | claude-sonnet-5.5 | paid | streamhub | native | THROTTLED (retry) |
| h2564 | claude-sonnet-5.5 | officeweb | chathub | agentless | THROTTLED (retry) |
| h2564 | claude-sonnet-5.5 | officeweb | chathub | native | THROTTLED (retry) |
| h2564 | claude-sonnet-5.5 | officeweb | streamhub | agentless | THROTTLED (retry) |
| h2564 | claude-sonnet-5.5 | officeweb | streamhub | native | THROTTLED (retry) |
| h2564 | claude-sonnet-5 | included | chathub | agentless | THROTTLED (retry) |
| h2564 | claude-sonnet-5 | included | chathub | native | THROTTLED (retry) |
| h2564 | claude-sonnet-5 | included | streamhub | agentless | THROTTLED (retry) |
| h2564 | claude-sonnet-5 | included | streamhub | native | THROTTLED (retry) |
| h2564 | claude-sonnet-5 | paid | chathub | agentless | InternalError x2 |
| h2564 | claude-sonnet-5 | paid | chathub | native | THROTTLED (retry) |
| h2564 | claude-sonnet-5 | paid | streamhub | agentless | InternalError x2 |
| h2564 | claude-sonnet-5 | paid | streamhub | native | THROTTLED (retry) |
| h2564 | claude-sonnet-5 | officeweb | chathub | agentless | THROTTLED (retry) |
| h2564 | claude-sonnet-5 | officeweb | chathub | native | THROTTLED (retry) |
| h2564 | claude-sonnet-5 | officeweb | streamhub | agentless | THROTTLED (retry) |
| h2564 | claude-sonnet-5 | officeweb | streamhub | native | THROTTLED (retry) |
| h2564 | claude-auto | included | chathub | agentless | THROTTLED (retry) |
| h2564 | claude-auto | included | chathub | native | THROTTLED (retry) |
| h2564 | claude-auto | included | streamhub | agentless | THROTTLED (retry) |
| h2564 | claude-auto | included | streamhub | native | THROTTLED (retry) |
| h2564 | claude-auto | paid | chathub | agentless | THROTTLED (retry) |
| h2564 | claude-auto | paid | chathub | native | THROTTLED (retry) |
| h2564 | claude-auto | paid | streamhub | agentless | InternalError x2 |
| h2564 | claude-auto | paid | streamhub | native | THROTTLED (retry) |
| h2564 | claude-auto | officeweb | chathub | agentless | THROTTLED (retry) |
| h2564 | claude-auto | officeweb | chathub | native | THROTTLED (retry) |
| h2564 | claude-auto | officeweb | streamhub | agentless | THROTTLED (retry) |
| h2564 | claude-auto | officeweb | streamhub | native | THROTTLED (retry) |
| h2564 | gpt-6-sol | included | chathub | agentless | THROTTLED (retry) |
| h2564 | gpt-6-sol | included | chathub | native | THROTTLED (retry) |
| h2564 | gpt-6-sol | included | streamhub | agentless | THROTTLED (retry) |
| h2564 | gpt-6-sol | included | streamhub | native | THROTTLED (retry) |
| h2564 | gpt-6-sol | paid | chathub | agentless | GPT-6 reasoning (DeepLeo) |
| h2564 | gpt-6-sol | paid | chathub | native | THROTTLED (retry) |
| h2564 | gpt-6-sol | paid | streamhub | agentless | GPT-6 reasoning (DeepLeo) |
| h2564 | gpt-6-sol | paid | streamhub | native | THROTTLED (retry) |
| h2564 | gpt-6-sol | officeweb | chathub | agentless | THROTTLED (retry) |
| h2564 | gpt-6-sol | officeweb | chathub | native | THROTTLED (retry) |
| h2564 | gpt-6-sol | officeweb | streamhub | agentless | THROTTLED (retry) |
| h2564 | gpt-6-sol | officeweb | streamhub | native | THROTTLED (retry) |
| h2564 | gpt-6.1-sol | included | chathub | agentless | THROTTLED (retry) |
| h2564 | gpt-6.1-sol | included | chathub | native | THROTTLED (retry) |
| h2564 | gpt-6.1-sol | included | streamhub | agentless | THROTTLED (retry) |
| h2564 | gpt-6.1-sol | included | streamhub | native | THROTTLED (retry) |
| h2564 | gpt-6.1-sol | paid | chathub | agentless | GPT-6 reasoning (DeepLeo) |
| h2564 | gpt-6.1-sol | paid | chathub | native | THROTTLED (retry) |
| h2564 | gpt-6.1-sol | paid | streamhub | agentless | GPT-6 reasoning (DeepLeo) |
| h2564 | gpt-6.1-sol | paid | streamhub | native | THROTTLED (retry) |
| h2564 | gpt-6.1-sol | officeweb | chathub | agentless | THROTTLED (retry) |
| h2564 | gpt-6.1-sol | officeweb | chathub | native | THROTTLED (retry) |
| h2564 | gpt-6.1-sol | officeweb | streamhub | agentless | THROTTLED (retry) |
| h2564 | gpt-6.1-sol | officeweb | streamhub | native | THROTTLED (retry) |
| h2564 | gpt-6.2-sol | included | chathub | agentless | THROTTLED (retry) |
| h2564 | gpt-6.2-sol | included | chathub | native | THROTTLED (retry) |
| h2564 | gpt-6.2-sol | included | streamhub | agentless | THROTTLED (retry) |
| h2564 | gpt-6.2-sol | included | streamhub | native | THROTTLED (retry) |
| h2564 | gpt-6.2-sol | paid | chathub | agentless | GPT-6 reasoning (DeepLeo) |
| h2564 | gpt-6.2-sol | paid | chathub | native | THROTTLED (retry) |
| h2564 | gpt-6.2-sol | paid | streamhub | agentless | GPT-6 reasoning (DeepLeo) |
| h2564 | gpt-6.2-sol | paid | streamhub | native | THROTTLED (retry) |
| h2564 | gpt-6.2-sol | officeweb | chathub | agentless | THROTTLED (retry) |
| h2564 | gpt-6.2-sol | officeweb | chathub | native | THROTTLED (retry) |
| h2564 | gpt-6.2-sol | officeweb | streamhub | agentless | THROTTLED (retry) |
| h2564 | gpt-6.2-sol | officeweb | streamhub | native | THROTTLED (retry) |
| h2564 | gpt-6-think-deeper | included | chathub | agentless | THROTTLED (retry) |
| h2564 | gpt-6-think-deeper | included | chathub | native | THROTTLED (retry) |
| h2564 | gpt-6-think-deeper | included | streamhub | agentless | THROTTLED (retry) |
| h2564 | gpt-6-think-deeper | included | streamhub | native | THROTTLED (retry) |
| h2564 | gpt-6-think-deeper | paid | chathub | agentless | GPT-5 self-id (DeepLeo) |
| h2564 | gpt-6-think-deeper | paid | chathub | native | THROTTLED (retry) |
| h2564 | gpt-6-think-deeper | paid | streamhub | agentless | GPT-5 self-id (DeepLeo) |
| h2564 | gpt-6-think-deeper | paid | streamhub | native | THROTTLED (retry) |
| h2564 | gpt-6-think-deeper | officeweb | chathub | agentless | THROTTLED (retry) |
| h2564 | gpt-6-think-deeper | officeweb | chathub | native | THROTTLED (retry) |
| h2564 | gpt-6-think-deeper | officeweb | streamhub | agentless | THROTTLED (retry) |
| h2564 | gpt-6-think-deeper | officeweb | streamhub | native | THROTTLED (retry) |
