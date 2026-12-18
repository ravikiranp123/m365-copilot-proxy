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

## h2564 — premium identities under `-paid` (`2026-12-18`, n=1)

h2564 has **no scenario env pin**, so `-paid` reaches the paid scenario directly.
Its live `metering` line proves it *holds* Claude budgets — yet every Claude paid
turn **dead-routed `InternalError`** (twice, after the proxy's retry). The GPT-6.x
Sol tones served fine and spent their budgets. So h2564's entitlement is a
distinct shape: budget counters allocated, but the Claude paid serving route is
dead here (contrast t10011, where the same ids served Opus 5.5 / Sonnet 5.5).

| model ID (`-chathub-agentless-paid`) | content_origin | served | note |
|---|---|---|---|
| `claude-opus-5.5` | — | **InternalError** ×2 | budget held (Opus 37/day, 32/wk) but route dead |
| `claude-sonnet-5.5` | — | **InternalError** ×2 | budget held (Sonnet 79/day, 149/wk) but route dead |
| `claude-sonnet-5` | — | **InternalError** ×2 | |
| `gpt-6-sol` | DeepLeo | GPT-6 reasoning (self-ID) | served |
| `gpt-6.1-sol` | DeepLeo | GPT-6 reasoning (self-ID) | served; budget 39/day, 72/wk |
| `gpt-6.2-sol` | DeepLeo | GPT-6 reasoning (self-ID, cutoff June 2026) | served; budget 39/day, 64/wk |
| `gpt-6-think-deeper` | DeepLeo | **GPT-5 chat model** (self-ID) | `tone=Gpt_6_Reasoning`, `turn_consumed=true`; same GPT-5-not-GPT-6 self-ID as t10011 |

### Transport axis — chathub vs streamhub (`2026-12-18`)

Swept every premium model under `-streamhub-…-paid` on both accounts to fill the
transport column the first sweeps missed. **Transport does not change premium
identity on either account** — streamhub matched chathub model-for-model:
- **t10011 streamhub-paid:** Opus 5.5, Sonnet 5.5, Sonnet 5, GPT-6 Sol ×3 all
  served as on chathub; `gpt-6-think-deeper` still GPT-5.6; `claude-auto` → Opus 5.5.
- **h2564 streamhub-paid:** Claude (`opus-5.5`, `sonnet-5.5`, `sonnet-5`,
  **and `claude-auto`**) all `InternalError` ×2, same as chathub; GPT-6 Sol ×3 +
  think-deeper served. So h2564's whole-Claude dead-route holds across transports,
  and `claude-auto` (Opus 5.5 by self-ID) dies with the rest of Claude there.

So for premium models the identity matrix collapses on the transport axis: only
**scenario × account** move identity; `-chathub`/`-streamhub` and `-native`/
`-agentless` do not (same conclusion Fable reached, F71.3). Transport still
matters for *budget* (`claude-auto` spends 0 on streamhub) and for native-MCP
tool survival (H71e), just not for which model answers.

**Metering read from the wire (answers an open cell):** h2564's turns log
`Opus 37/32 · Sonnet 79/149 · GPT-6.1 Sol 39/72 · GPT-6.2 Sol 39/64` — so the
GPT-6.x Sol budgets **do** tick on this account (one off 40), confirming Sol paid
turns spend even though `x_m365_route.budget` shows `none` (they're not in
`METERED_BUDGETS`). The Claude `InternalError` is n=1×2 and *could* be a transient
(the §23 premium-transient pattern), not a hard dead-route — re-test before
treating as settled.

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

- [x] h2564 premium `-paid`: Claude dead-routes `InternalError` (budget held but
      route dead, n=1×2, maybe transient); GPT-6.x Sol serves. Re-test the Claude
      InternalError to rule out a transient.
- [x] GPT-6.x Sol budget spend — confirmed via h2564 `metering` (39/40, ticks).
- [ ] A credited account: `claude-fable-streamhub-paid` → real Fable self-ID + quality (H71f.1).
- [ ] `gpt-6-think-deeper` true identity (GPT-6 vs GPT-5.6) via capability probe.
- [ ] StreamHub native-MCP turn-2 tool survival per model (H71e), now that the
      self-fulfilling turn-0 reset is OFF by default.
