# Full variable-space coverage (§71)

Every combination of account × model × scenario × transport × agent. "MISSED" = not yet run.
Tested cells are n=1, read via x_m365_route + self-id (self-id is weak; trust content_origin).

Coverage: **40/216** cells tested.

| account | model | scenario | transport | agent | result |
|---|---|---|---|---|---|
| t10011 | claude-opus-4.8 | included | chathub | agentless | Opus 4.8 (DeepLeo) |
| t10011 | claude-opus-4.8 | included | chathub | native | MISSED |
| t10011 | claude-opus-4.8 | included | streamhub | agentless | MISSED |
| t10011 | claude-opus-4.8 | included | streamhub | native | MISSED |
| t10011 | claude-opus-4.8 | paid | chathub | agentless | MISSED |
| t10011 | claude-opus-4.8 | paid | chathub | native | MISSED |
| t10011 | claude-opus-4.8 | paid | streamhub | agentless | MISSED |
| t10011 | claude-opus-4.8 | paid | streamhub | native | MISSED |
| t10011 | claude-opus-4.8 | officeweb | chathub | agentless | MISSED |
| t10011 | claude-opus-4.8 | officeweb | chathub | native | MISSED |
| t10011 | claude-opus-4.8 | officeweb | streamhub | agentless | MISSED |
| t10011 | claude-opus-4.8 | officeweb | streamhub | native | MISSED |
| t10011 | claude-opus-5.5 | included | chathub | agentless | Opus 4.8 ←env forced incl (DeepLeo) |
| t10011 | claude-opus-5.5 | included | chathub | native | MISSED |
| t10011 | claude-opus-5.5 | included | streamhub | agentless | MISSED |
| t10011 | claude-opus-5.5 | included | streamhub | native | MISSED |
| t10011 | claude-opus-5.5 | paid | chathub | agentless | Opus 5.5 (DeepLeo) budget-1 |
| t10011 | claude-opus-5.5 | paid | chathub | native | MISSED |
| t10011 | claude-opus-5.5 | paid | streamhub | agentless | Opus 5.5 (DeepLeo) |
| t10011 | claude-opus-5.5 | paid | streamhub | native | MISSED |
| t10011 | claude-opus-5.5 | officeweb | chathub | agentless | MISSED |
| t10011 | claude-opus-5.5 | officeweb | chathub | native | MISSED |
| t10011 | claude-opus-5.5 | officeweb | streamhub | agentless | MISSED |
| t10011 | claude-opus-5.5 | officeweb | streamhub | native | MISSED |
| t10011 | claude-sonnet-5.5 | included | chathub | agentless | Sonnet 4.6 (DeepLeo) |
| t10011 | claude-sonnet-5.5 | included | chathub | native | MISSED |
| t10011 | claude-sonnet-5.5 | included | streamhub | agentless | MISSED |
| t10011 | claude-sonnet-5.5 | included | streamhub | native | MISSED |
| t10011 | claude-sonnet-5.5 | paid | chathub | agentless | Sonnet 5.5 (DeepLeo) budget-1 |
| t10011 | claude-sonnet-5.5 | paid | chathub | native | MISSED |
| t10011 | claude-sonnet-5.5 | paid | streamhub | agentless | Sonnet 5.5 (DeepLeo) |
| t10011 | claude-sonnet-5.5 | paid | streamhub | native | MISSED |
| t10011 | claude-sonnet-5.5 | officeweb | chathub | agentless | MISSED |
| t10011 | claude-sonnet-5.5 | officeweb | chathub | native | MISSED |
| t10011 | claude-sonnet-5.5 | officeweb | streamhub | agentless | MISSED |
| t10011 | claude-sonnet-5.5 | officeweb | streamhub | native | MISSED |
| t10011 | claude-sonnet-5 | included | chathub | agentless | Sonnet 4.6 (DeepLeo) |
| t10011 | claude-sonnet-5 | included | chathub | native | MISSED |
| t10011 | claude-sonnet-5 | included | streamhub | agentless | MISSED |
| t10011 | claude-sonnet-5 | included | streamhub | native | MISSED |
| t10011 | claude-sonnet-5 | paid | chathub | agentless | Sonnet 5 (DeepLeo) |
| t10011 | claude-sonnet-5 | paid | chathub | native | MISSED |
| t10011 | claude-sonnet-5 | paid | streamhub | agentless | Sonnet 5 (DeepLeo) |
| t10011 | claude-sonnet-5 | paid | streamhub | native | MISSED |
| t10011 | claude-sonnet-5 | officeweb | chathub | agentless | MISSED |
| t10011 | claude-sonnet-5 | officeweb | chathub | native | MISSED |
| t10011 | claude-sonnet-5 | officeweb | streamhub | agentless | MISSED |
| t10011 | claude-sonnet-5 | officeweb | streamhub | native | MISSED |
| t10011 | claude-auto | included | chathub | agentless | MISSED |
| t10011 | claude-auto | included | chathub | native | MISSED |
| t10011 | claude-auto | included | streamhub | agentless | GPT-5.6 self-id (DeepLeo) |
| t10011 | claude-auto | included | streamhub | native | MISSED |
| t10011 | claude-auto | paid | chathub | agentless | MISSED |
| t10011 | claude-auto | paid | chathub | native | MISSED |
| t10011 | claude-auto | paid | streamhub | agentless | Opus 5.5 (DeepLeo) |
| t10011 | claude-auto | paid | streamhub | native | MISSED |
| t10011 | claude-auto | officeweb | chathub | agentless | MISSED |
| t10011 | claude-auto | officeweb | chathub | native | MISSED |
| t10011 | claude-auto | officeweb | streamhub | agentless | MISSED |
| t10011 | claude-auto | officeweb | streamhub | native | MISSED |
| t10011 | gpt-6-sol | included | chathub | agentless | GPT-6 reasoning (DeepLeo) |
| t10011 | gpt-6-sol | included | chathub | native | MISSED |
| t10011 | gpt-6-sol | included | streamhub | agentless | MISSED |
| t10011 | gpt-6-sol | included | streamhub | native | MISSED |
| t10011 | gpt-6-sol | paid | chathub | agentless | GPT-6 reasoning (DeepLeo) |
| t10011 | gpt-6-sol | paid | chathub | native | MISSED |
| t10011 | gpt-6-sol | paid | streamhub | agentless | GPT-6 reasoning (DeepLeo) |
| t10011 | gpt-6-sol | paid | streamhub | native | MISSED |
| t10011 | gpt-6-sol | officeweb | chathub | agentless | MISSED |
| t10011 | gpt-6-sol | officeweb | chathub | native | MISSED |
| t10011 | gpt-6-sol | officeweb | streamhub | agentless | MISSED |
| t10011 | gpt-6-sol | officeweb | streamhub | native | MISSED |
| t10011 | gpt-6.1-sol | included | chathub | agentless | GPT-6 reasoning (DeepLeo) |
| t10011 | gpt-6.1-sol | included | chathub | native | MISSED |
| t10011 | gpt-6.1-sol | included | streamhub | agentless | MISSED |
| t10011 | gpt-6.1-sol | included | streamhub | native | MISSED |
| t10011 | gpt-6.1-sol | paid | chathub | agentless | GPT-6 reasoning (DeepLeo) |
| t10011 | gpt-6.1-sol | paid | chathub | native | MISSED |
| t10011 | gpt-6.1-sol | paid | streamhub | agentless | GPT-6 reasoning (DeepLeo) |
| t10011 | gpt-6.1-sol | paid | streamhub | native | MISSED |
| t10011 | gpt-6.1-sol | officeweb | chathub | agentless | MISSED |
| t10011 | gpt-6.1-sol | officeweb | chathub | native | MISSED |
| t10011 | gpt-6.1-sol | officeweb | streamhub | agentless | MISSED |
| t10011 | gpt-6.1-sol | officeweb | streamhub | native | MISSED |
| t10011 | gpt-6.2-sol | included | chathub | agentless | GPT-6 reasoning (DeepLeo) |
| t10011 | gpt-6.2-sol | included | chathub | native | MISSED |
| t10011 | gpt-6.2-sol | included | streamhub | agentless | MISSED |
| t10011 | gpt-6.2-sol | included | streamhub | native | MISSED |
| t10011 | gpt-6.2-sol | paid | chathub | agentless | GPT-6 reasoning (DeepLeo) |
| t10011 | gpt-6.2-sol | paid | chathub | native | MISSED |
| t10011 | gpt-6.2-sol | paid | streamhub | agentless | GPT-6 reasoning (DeepLeo) |
| t10011 | gpt-6.2-sol | paid | streamhub | native | MISSED |
| t10011 | gpt-6.2-sol | officeweb | chathub | agentless | MISSED |
| t10011 | gpt-6.2-sol | officeweb | chathub | native | MISSED |
| t10011 | gpt-6.2-sol | officeweb | streamhub | agentless | MISSED |
| t10011 | gpt-6.2-sol | officeweb | streamhub | native | MISSED |
| t10011 | gpt-6-think-deeper | included | chathub | agentless | GPT-5.6 self-id (DeepLeo) |
| t10011 | gpt-6-think-deeper | included | chathub | native | MISSED |
| t10011 | gpt-6-think-deeper | included | streamhub | agentless | MISSED |
| t10011 | gpt-6-think-deeper | included | streamhub | native | MISSED |
| t10011 | gpt-6-think-deeper | paid | chathub | agentless | GPT-5.6 self-id (DeepLeo) |
| t10011 | gpt-6-think-deeper | paid | chathub | native | MISSED |
| t10011 | gpt-6-think-deeper | paid | streamhub | agentless | GPT-5.6 self-id (DeepLeo) |
| t10011 | gpt-6-think-deeper | paid | streamhub | native | MISSED |
| t10011 | gpt-6-think-deeper | officeweb | chathub | agentless | MISSED |
| t10011 | gpt-6-think-deeper | officeweb | chathub | native | MISSED |
| t10011 | gpt-6-think-deeper | officeweb | streamhub | agentless | MISSED |
| t10011 | gpt-6-think-deeper | officeweb | streamhub | native | MISSED |
| h2564 | claude-opus-4.8 | included | chathub | agentless | InternalError (premium-only dead route) |
| h2564 | claude-opus-4.8 | included | chathub | native | MISSED |
| h2564 | claude-opus-4.8 | included | streamhub | agentless | MISSED |
| h2564 | claude-opus-4.8 | included | streamhub | native | MISSED |
| h2564 | claude-opus-4.8 | paid | chathub | agentless | MISSED |
| h2564 | claude-opus-4.8 | paid | chathub | native | MISSED |
| h2564 | claude-opus-4.8 | paid | streamhub | agentless | MISSED |
| h2564 | claude-opus-4.8 | paid | streamhub | native | MISSED |
| h2564 | claude-opus-4.8 | officeweb | chathub | agentless | MISSED |
| h2564 | claude-opus-4.8 | officeweb | chathub | native | MISSED |
| h2564 | claude-opus-4.8 | officeweb | streamhub | agentless | MISSED |
| h2564 | claude-opus-4.8 | officeweb | streamhub | native | MISSED |
| h2564 | claude-opus-5.5 | included | chathub | agentless | MISSED |
| h2564 | claude-opus-5.5 | included | chathub | native | MISSED |
| h2564 | claude-opus-5.5 | included | streamhub | agentless | MISSED |
| h2564 | claude-opus-5.5 | included | streamhub | native | MISSED |
| h2564 | claude-opus-5.5 | paid | chathub | agentless | InternalError x2 (budget held, route dead) |
| h2564 | claude-opus-5.5 | paid | chathub | native | MISSED |
| h2564 | claude-opus-5.5 | paid | streamhub | agentless | InternalError x2 |
| h2564 | claude-opus-5.5 | paid | streamhub | native | MISSED |
| h2564 | claude-opus-5.5 | officeweb | chathub | agentless | MISSED |
| h2564 | claude-opus-5.5 | officeweb | chathub | native | MISSED |
| h2564 | claude-opus-5.5 | officeweb | streamhub | agentless | MISSED |
| h2564 | claude-opus-5.5 | officeweb | streamhub | native | MISSED |
| h2564 | claude-sonnet-5.5 | included | chathub | agentless | MISSED |
| h2564 | claude-sonnet-5.5 | included | chathub | native | MISSED |
| h2564 | claude-sonnet-5.5 | included | streamhub | agentless | MISSED |
| h2564 | claude-sonnet-5.5 | included | streamhub | native | MISSED |
| h2564 | claude-sonnet-5.5 | paid | chathub | agentless | InternalError x2 (budget held, route dead) |
| h2564 | claude-sonnet-5.5 | paid | chathub | native | MISSED |
| h2564 | claude-sonnet-5.5 | paid | streamhub | agentless | InternalError x2 |
| h2564 | claude-sonnet-5.5 | paid | streamhub | native | MISSED |
| h2564 | claude-sonnet-5.5 | officeweb | chathub | agentless | MISSED |
| h2564 | claude-sonnet-5.5 | officeweb | chathub | native | MISSED |
| h2564 | claude-sonnet-5.5 | officeweb | streamhub | agentless | MISSED |
| h2564 | claude-sonnet-5.5 | officeweb | streamhub | native | MISSED |
| h2564 | claude-sonnet-5 | included | chathub | agentless | MISSED |
| h2564 | claude-sonnet-5 | included | chathub | native | MISSED |
| h2564 | claude-sonnet-5 | included | streamhub | agentless | MISSED |
| h2564 | claude-sonnet-5 | included | streamhub | native | MISSED |
| h2564 | claude-sonnet-5 | paid | chathub | agentless | InternalError x2 |
| h2564 | claude-sonnet-5 | paid | chathub | native | MISSED |
| h2564 | claude-sonnet-5 | paid | streamhub | agentless | InternalError x2 |
| h2564 | claude-sonnet-5 | paid | streamhub | native | MISSED |
| h2564 | claude-sonnet-5 | officeweb | chathub | agentless | MISSED |
| h2564 | claude-sonnet-5 | officeweb | chathub | native | MISSED |
| h2564 | claude-sonnet-5 | officeweb | streamhub | agentless | MISSED |
| h2564 | claude-sonnet-5 | officeweb | streamhub | native | MISSED |
| h2564 | claude-auto | included | chathub | agentless | MISSED |
| h2564 | claude-auto | included | chathub | native | MISSED |
| h2564 | claude-auto | included | streamhub | agentless | MISSED |
| h2564 | claude-auto | included | streamhub | native | MISSED |
| h2564 | claude-auto | paid | chathub | agentless | MISSED |
| h2564 | claude-auto | paid | chathub | native | MISSED |
| h2564 | claude-auto | paid | streamhub | agentless | InternalError x2 |
| h2564 | claude-auto | paid | streamhub | native | MISSED |
| h2564 | claude-auto | officeweb | chathub | agentless | MISSED |
| h2564 | claude-auto | officeweb | chathub | native | MISSED |
| h2564 | claude-auto | officeweb | streamhub | agentless | MISSED |
| h2564 | claude-auto | officeweb | streamhub | native | MISSED |
| h2564 | gpt-6-sol | included | chathub | agentless | MISSED |
| h2564 | gpt-6-sol | included | chathub | native | MISSED |
| h2564 | gpt-6-sol | included | streamhub | agentless | MISSED |
| h2564 | gpt-6-sol | included | streamhub | native | MISSED |
| h2564 | gpt-6-sol | paid | chathub | agentless | GPT-6 reasoning (DeepLeo) |
| h2564 | gpt-6-sol | paid | chathub | native | MISSED |
| h2564 | gpt-6-sol | paid | streamhub | agentless | GPT-6 reasoning (DeepLeo) |
| h2564 | gpt-6-sol | paid | streamhub | native | MISSED |
| h2564 | gpt-6-sol | officeweb | chathub | agentless | MISSED |
| h2564 | gpt-6-sol | officeweb | chathub | native | MISSED |
| h2564 | gpt-6-sol | officeweb | streamhub | agentless | MISSED |
| h2564 | gpt-6-sol | officeweb | streamhub | native | MISSED |
| h2564 | gpt-6.1-sol | included | chathub | agentless | MISSED |
| h2564 | gpt-6.1-sol | included | chathub | native | MISSED |
| h2564 | gpt-6.1-sol | included | streamhub | agentless | MISSED |
| h2564 | gpt-6.1-sol | included | streamhub | native | MISSED |
| h2564 | gpt-6.1-sol | paid | chathub | agentless | GPT-6 reasoning (DeepLeo) |
| h2564 | gpt-6.1-sol | paid | chathub | native | MISSED |
| h2564 | gpt-6.1-sol | paid | streamhub | agentless | GPT-6 reasoning (DeepLeo) |
| h2564 | gpt-6.1-sol | paid | streamhub | native | MISSED |
| h2564 | gpt-6.1-sol | officeweb | chathub | agentless | MISSED |
| h2564 | gpt-6.1-sol | officeweb | chathub | native | MISSED |
| h2564 | gpt-6.1-sol | officeweb | streamhub | agentless | MISSED |
| h2564 | gpt-6.1-sol | officeweb | streamhub | native | MISSED |
| h2564 | gpt-6.2-sol | included | chathub | agentless | MISSED |
| h2564 | gpt-6.2-sol | included | chathub | native | MISSED |
| h2564 | gpt-6.2-sol | included | streamhub | agentless | MISSED |
| h2564 | gpt-6.2-sol | included | streamhub | native | MISSED |
| h2564 | gpt-6.2-sol | paid | chathub | agentless | GPT-6 reasoning (DeepLeo) |
| h2564 | gpt-6.2-sol | paid | chathub | native | MISSED |
| h2564 | gpt-6.2-sol | paid | streamhub | agentless | GPT-6 reasoning (DeepLeo) |
| h2564 | gpt-6.2-sol | paid | streamhub | native | MISSED |
| h2564 | gpt-6.2-sol | officeweb | chathub | agentless | MISSED |
| h2564 | gpt-6.2-sol | officeweb | chathub | native | MISSED |
| h2564 | gpt-6.2-sol | officeweb | streamhub | agentless | MISSED |
| h2564 | gpt-6.2-sol | officeweb | streamhub | native | MISSED |
| h2564 | gpt-6-think-deeper | included | chathub | agentless | MISSED |
| h2564 | gpt-6-think-deeper | included | chathub | native | MISSED |
| h2564 | gpt-6-think-deeper | included | streamhub | agentless | MISSED |
| h2564 | gpt-6-think-deeper | included | streamhub | native | MISSED |
| h2564 | gpt-6-think-deeper | paid | chathub | agentless | GPT-5 self-id (DeepLeo) |
| h2564 | gpt-6-think-deeper | paid | chathub | native | MISSED |
| h2564 | gpt-6-think-deeper | paid | streamhub | agentless | GPT-5 self-id (DeepLeo) |
| h2564 | gpt-6-think-deeper | paid | streamhub | native | MISSED |
| h2564 | gpt-6-think-deeper | officeweb | chathub | agentless | MISSED |
| h2564 | gpt-6-think-deeper | officeweb | chathub | native | MISSED |
| h2564 | gpt-6-think-deeper | officeweb | streamhub | agentless | MISSED |
| h2564 | gpt-6-think-deeper | officeweb | streamhub | native | MISSED |
