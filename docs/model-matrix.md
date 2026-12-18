# Model identity matrix (§71 live sweep)

What each model ID *actually* serves, read live through the per-request route
suffixes (`-chathub`/`-streamhub`, `-native`/`-agentless`, `-included`/`-paid`;
`M365_LIST_ROUTE_VARIANTS=1`). This is the running scoreboard for the §71
hypotheses in [`hypotheses.md`](hypotheses.md); update a cell when a turn lands.

**Identity = tone × scenario × transport × account entitlement.** No single-account
reading generalises (F71.2). Every row names the account and date it was read on.

**Evidence ranking.** Trust the wire over the model's words:
1. `content_origin` (backend label: `DeepLeo`, `MaestroGrain`, …) — the model can't author it.
2. metering / billing (`x_m365_*_remaining`, `OutOfCredits`, credit charge) — what the account was charged.
3. knowledge-cutoff / capability probe — corroborates identity.
4. **self-ID ("I'm based on X") — weakest.** The system prompt says "You are Microsoft Copilot", so this is the model's *belief*: instructable, hallucinated, or generic. Use only to corroborate 1–3, never alone.

All rows below: **n=1** unless noted.

## Accounts under test

| profile | port | license | native MCP | notes |
|---|---|---|---|---|
| `t10011` | 4241 | premium (Opus 4.8 serves); env pins `M365_SCENARIO=OfficeWebIncludedCopilot` | dev agent (`sentinelMcpDevAgent`, :4241 tunnel) | the working premium account for the sweep |
| `h2564` | 4242 | premium but *different* shape (Opus 4.8 dead-routes; holds Opus 5.5 weekly access) | none | the "different again" account (F71.2) |

Both run from this worktree while their main-checkout copies are stopped (no MSAL
thrash).

## t10011 — premium identities (`2026-12-18`)

The profile pins the **included** scenario, so a *bare* premium ID is forced onto
the included model; the `-paid` suffix overrides the env to reach the paid model.

| model ID | scenario | content_origin | served (self-ID) | budget drawn |
|---|---|---|---|---|
| `claude-opus-4.8` | included | DeepLeo | **Claude Opus 4.8** | none (free) |
| `claude-opus-5.5` (bare) | included (env) | DeepLeo | Claude Opus **4.8** ← env forces included | none |
| `claude-opus-5.5-…-paid` | paid | DeepLeo | **Claude Opus 5.5** | `ClaudeOpusQueryDaily` −1 |
| `claude-sonnet-5.5` (bare) | included (env) | DeepLeo | Claude Sonnet **4.6** | none |
| `claude-sonnet-5.5-…-paid` | paid | DeepLeo | **Claude Sonnet 5.5** | `ClaudeSonnet55QueryDaily` −1 |
| `claude-sonnet-5-…-paid` | paid | DeepLeo | **Claude Sonnet 5** | none (unmetered) |
| `gpt-6-sol-…-paid` | paid | DeepLeo | GPT-6 reasoning | none in `x_m365_route`* |
| `gpt-6.1-sol-…-paid` | paid | DeepLeo | GPT-6 reasoning | none in `x_m365_route`* |
| `gpt-6.2-sol-…-paid` | paid | DeepLeo | GPT-6 reasoning | none in `x_m365_route`* |
| `gpt-6-think-deeper-…-paid` | paid | DeepLeo | **GPT-5.6** (self-ID) — *not* GPT-6 | none |
| `claude-auto` | included (env) | DeepLeo | GPT-5.6 (self-ID) | none |

*The GPT-6.x Sol budgets (`GPT61SolQuery*`, `GPT62SolQuery*`) aren't in
`METERED_BUDGETS`, so `meteredBudgetOf` returns null and `x_m365_route.budget`
shows `none` even where the account's `metering` map may tick them (§66 F186/F188).
Budget=none here means "not surfaced", not "provably free" — read `metering` to be sure.

**Caveats to chase (not yet settled):**
- `gpt-6-think-deeper` self-IDs as GPT-5.6 even on paid — is the `Gpt_6_Reasoning`
  tone actually GPT-6, or is self-ID wrong / the tone mislabeled? Needs a
  capability/cutoff probe, not self-ID.
- Whether the GPT-6.x Sol paid turns actually spent their Sol budget on t10011
  (read the `metering` delta, not `x_m365_route`).

## Fable — fully swept (F71.1–F71.3), REMOVED from catalog

| account | scenario | content_origin | served |
|---|---|---|---|
| t10011 | included (any transport/agent) | DeepLeo | GPT-5 (Aug-2025) |
| t10011 | paid | **MaestroGrain** | **OutOfCredits** — real Fable backend, needs AI credits |
| h2564 | included | DeepLeo | GPT-5 (Aug-2025) |
| h2564 | paid / streamhub-default | DeepLeo | GPT-5.6 (Dec-2025) — never reaches MaestroGrain |

Transport and agent are **irrelevant** to Fable identity; only scenario × account
move it. Real Fable (MaestroGrain) needs a **credited** account's paid scenario —
open as **H71f.1**. Dropped from `/v1/models` (`2026-12-18`); tone mapping kept so
an explicit `claude-fable-…-paid` still routes for a future credited test.

## Open cells

- [ ] h2564 premium identities under `-paid` (opus/sonnet) — does its "different
      premium shape" serve 5.5, or something else?
- [ ] A credited account: `claude-fable-streamhub-paid` → real Fable self-ID + quality (H71f.1).
- [ ] GPT-6.x Sol: confirm budget spend via `metering` delta per account.
- [ ] `gpt-6-think-deeper` true identity (GPT-6 vs GPT-5.6) via capability probe.
- [ ] StreamHub native-MCP turn-2 tool survival per model (H71e), now that the
      self-fulfilling turn-0 reset is OFF by default.
