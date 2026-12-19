# Final implementation plan — honest model routing via config

> Goal: when you pick a model you get **exactly that model**, know whether it
> costs you, and keep native tools working — set almost entirely in config, with
> the smallest possible code footprint, so pulling from origin stays easy and
> anyone not using this just gets the standard behaviour.
>
> Companion refs: `docs/native-tools-architecture.md` (the one-channel native
> bridge + turn-2 discovery bug), `docs/model-matrix-full.md` (the evidence).

---

## 0. Core principle: the id you pick equals the model you get

Identity is decided by **scenario**, not the id string:
- `included` scenario -> Opus **4.8** / Sonnet **4.6** (older, real, unmetered).
- `paid` scenario -> Opus **5.5** / Sonnet **5.5** (newest, finite daily quota).

Therefore the catalog MUST name free routes with the **4.8 / 4.6** ids and paid
routes with the **5.5** ids. Never `claude-opus-5.5 + included` (it serves 4.8 —
a lie). This is the whole point of the effort; do not violate it.

Transport is decided per model (Claude needs streamhub, GPT needs chathub — see
§3). Cost posture is the scenario: bare/included = free, `paid` = spends quota.

---

## 1. What already exists (integration + this branch)

Already in **integration** (untouched by us, keep relying on it):
- Multi-user profile routing, per-profile worker processes, profile state /
  availability, `sentMessageCount` conversation tracking, the native MCP bridge
  (`mcp-bridge.ts`), `M365_TRANSPORT` / `M365_SCENARIO` / `M365_BACKENDS` envs.

Built on **this branch** (21 commits, +1481/-113; the mechanism is done):
- Per-request transport/agent/scenario **suffixes** (`a098bf9`, `796c14c`).
- **model-policy** module: cost-tier filter, route-level allow/deny, per-model
  default routes, credit-safe defaults (`2b067ed`, `beaa269`); new file
  `packages/core/src/model-policy.ts`.
- Exhaustion-scope **bugfix** (credit OutOfCredits scoped per model@scenario) +
  Fable dropped from catalog (`85e4b94`).
- Config->env plumbing: `profiles.ts` (`modelPolicy`/`observe` types),
  `worker-env.ts` + `scripts/profiles.ts` (serialize to `M365_MODEL_POLICY`).
- Route telemetry `x_m365_route` + `[access]` log (`e8d6955`) — OPTIONAL, keep.

NOT built (be honest):
- A `paid/` catalog **namespace** — not implemented. Use honest ids instead
  (4.8=free, 5.5=paid). No code needed.
- **Budget-based paid->included fallback** — NOT built. Today an exhausted paid
  route returns 429/OutOfCredits; it does not silently drop to 4.8. This is the
  only genuinely new feature if wanted (§6, a real code change — decision first).

---

## 2. Transport has ONE source of truth per model

Resolution order in `getTurnRouting` (copilot.ts): request suffix > policy route
> `STREAMHUB_MODELS` hardcode > global `M365_TRANSPORT`. To avoid two competing
defaults:

- **Set transport only in `modelPolicy.routes`** (one entry per exposed model).
- **Do NOT set `M365_TRANSPORT` in proxyctl** — leave the code default (chathub)
  as the harmless floor for unlisted/standard models (non-users get standard).
- **Do not expose `claude-auto`** — it is pinned to streamhub in code
  (`STREAMHUB_MODELS`) and its served model is unobservable. Skipping it means
  the one in-code transport pin never fires. (Single documented exception.)

Result: a model's transport is read in exactly one place — its route line.

---

## 3. The config (this is ~all of the work)

### 3a. proxyctl `proxies/.proxyctl/proxies.toml` -> `[proxies.m365.lifecycle.env]`
Global, applies to every profile. Keep it minimal — only cross-cutting safety:
```toml
M365_BACKENDS = "chat"          # credit fence: cowork/code unreachable (already set)
M365_AVOID_THROTTLING = "1"     # already set
M365_DEBUG = "1"                # already set; enables [access] log
# NO M365_TRANSPORT  (transport lives per-model in modelPolicy.routes)
# NO M365_SCENARIO   (scenario lives per-model in routes; bare = included/free)
```

### 3b. Per-profile `config/profiles.json` -> each profile's `modelPolicy`
The single JSON that encodes allowed models + per-model transport + scenario +
credit safety. Serialized verbatim to `M365_MODEL_POLICY`.
```json
"modelPolicy": {
  "allowCredits": false,
  "allowMetered": true,
  "routes": {
    "claude-opus-4.8":   { "transport": "streamhub", "scenario": "included" },
    "claude-sonnet-4.6": { "transport": "streamhub", "scenario": "included" },
    "claude-opus-5.5":   { "transport": "streamhub", "scenario": "paid" },
    "claude-sonnet-5.5": { "transport": "streamhub", "scenario": "paid" },
    "gpt-6-sol":         { "transport": "chathub",   "scenario": "included" }
  },
  "rules": [
    { "deny": { "model": "gpt-*", "transport": "streamhub" } }
  ]
}
```
- `routes` — honest per-model transport+scenario (4.8/4.6 free, 5.5 paid, GPT on
  chathub). The id names the real model.
- `rules` — `deny gpt-* on streamhub` encodes “GPT turn-2 fails on streamhub, so
  don’t allow it there” on decomposed axes, no suffix strings.
- `allowCredits:false` keeps Astra/Fable/cowork/code out. `allowMetered:true`
  lets the 5.5 paid routes through (daily budget is fine).

### 3c. Which models each profile exposes
- **Claude-capable accounts (t10011, ato):** all five routes above.
- Account activation is operator-managed. Do not change unrelated profiles; stopped workers contribute no models to discovery.
- GPT-only accounts could expose only the `gpt-6-sol` chathub route (pending §5).

---

## 4. The models to use (the answer)

| pick this id | transport+scenario | you get | cost |
|---|---|---|---|
| **claude-opus-4.8**  | streamhub + included | Opus 4.8 (real) | free, unmetered — daily driver |
| claude-sonnet-4.6    | streamhub + included | Sonnet 4.6 | free, unmetered |
| **claude-opus-5.5**  | streamhub + paid | Opus 5.5 (real) | finite daily quota (small) |
| claude-sonnet-5.5    | streamhub + paid | Sonnet 5.5 | finite daily quota (generous) |
| gpt-6-sol            | chathub + included | GPT-6 reasoning | free (pending §5) |

Native tools: Claude on streamhub recovers from the turn-2 discovery hiccup; GPT
only survives it on **chathub** (hence the transport split).

---

## 5. OPEN: confirm GPT-chathub before shipping GPT (n=1)

`gpt-6-sol-chathub-native` completed a real turn-2 tool loop **once**. Before
wiring the `gpt-6-sol` route in as reliable, rerun it 3x (free, included).
- Holds -> ship the chathub GPT route.
- Flaky -> drop GPT entirely; Claude-only is the safe default regardless.

---

## 6. OPEN DECISION: budget-based paid->included fallback

Today an exhausted paid route (e.g. Opus 5.5 after the daily quota, which you hit)
returns 429. Options:
- **(A) Accept it** — caller switches to the 4.8 id manually. Zero code. Ships now.
- **(B) Auto-fallback** — when a model’s metered budget is exhausted, the route
  resolver downgrades paid->included for that model (5.5->4.8) instead of 429.
  Real code change in the route/budget path + a test. ~Half a day.
Recommend (A) for the first ship; revisit (B) if the 429s annoy in practice.

---

## 7. Minimal cherry-pick to integration (keep merges easy)

Porting footprint is mostly additive (new `model-policy.ts`, new optional config
fields) — low conflict. The in-place edits (`handler.ts`, `backends.ts`,
`copilot.ts`, `index.ts`) are the rebase-sensitive part.

Take (functional minimum):
- `a098bf9` transport/agent suffix routing
- `796c14c` scenario suffix
- `2b067ed` + `beaa269` model-policy (routes/rules/credit filter) + plumbing
- `85e4b94` exhaustion-scope bugfix
- `e8d6955` route telemetry (OPTIONAL but recommended — it is the “proof you got
  the model” line; debug-gated, inert when off)

Leave behind (eval-only): `5192d33` (-officeweb suffix), all `docs/model-matrix*`
and hypotheses/agents-voice doc commits, the turn-budget default-flip.

Deployment configuration is separate from Git integration: `config/profiles.json` is ignored. The tracked `config/profiles.example.json` contains the approved Claude policy and shared-agent placeholder. Updating the example does not migrate live accounts. Catalog policy is evaluated after default-route resolution, just as requests are, and managed discovery uses actual ready workers rather than replicating a static catalog.

Every feature is gated by the presence of `modelPolicy`/a suffix, so when policy
is absent the code paths are unchanged -> **non-users get identical standard
behaviour**, and upstream changes rarely collide.

---

## 8. Rollout order

1. Confirm GPT-chathub x3 (§5); decide GPT in/out.
2. Decide §6 (A or B). Default A.
3. Integrate §7; build affected packages and run focused policy, gateway and CSV provisioning tests.
4. Preserve the live registry's ports, data directories and credentials. Apply exact route allow rules and defaults to approved accounts; set their installed native MCP agent. Use the default profile as the CSV template (or select one with `M365_USER_POOL_PROFILE_TEMPLATE`). Leave unrelated accounts unchanged. Keep global safety flags in `proxies.toml`; do not add global transport/scenario pins.
5. Stop/start only the affected running workers and gateway, never all registered accounts implicitly. Verify `/v1/models` is the union of ready workers' approved routes and a bare
   `claude-opus-4.8` turn logs `scenario=included transport=streamhub` serving 4.8.
6. One Claude + (if kept) one GPT 2-turn native tool run as the smoke test.

---

## Appendix A — Final verified matrix (the evidence)

n=1 per cell. **Trust `content_origin` (DeepLeo/MaestroGrain) over self-id.**
Full 216-cell table: `docs/model-matrix-full.md`. Real coverage 116/216 (h2564's
92 cells throttle-blocked — moot, it's being disabled).

### Load-bearing findings
- **Identity = scenario × account only.** Transport and agent do NOT change which
  model serves. `included` → 4.8/4.6; `paid`/`officeweb` → 5.5. The id string is
  just a label — the scenario decides.
- **`officeweb` ≡ paid for identity** (serves 5.5), not a distinct tier.
- **StreamHub budget spend is unobservable, not free (F71.4 corrected `2026-12-19`):**
  `handler.ts:2350` hardcodes `turn_consumed: chat && transport !== "streamhub" && !info.emptyReply`,
  and StreamHub emits no `throttling.metering` frame on paid `Claude_Opus`. Opus 5.5
  **does** deduct daily budget on StreamHub; only chathub reports it.
- **Native tools turn-2:** Claude recovers on streamhub; GPT only on chathub
  (the discovery-wrapper staleness, see native-tools-architecture.md).
- **h2564 = different class:** all Claude routes dead (`InternalError`, budgets
  held but route dead); only GPT-6 Sol serves. No agent-install permission.
  Account start/stop remains the operator's choice; no account-specific code or config exclusion.

### t10011 — identity by model × scenario (the account that ships)
Transport/agent collapsed (they don't affect identity); spend noted where metered.

| requested id | included | paid | cost (paid) |
|---|---|---|---|
| claude-opus-4.8   | **Opus 4.8** | Opus 5.5 | — |
| claude-opus-5.5   | Opus 4.8 (env-forced) | **Opus 5.5** | chathub −1 / streamhub charged (unobservable) |
| claude-sonnet-5.5 | Sonnet 4.6 | **Sonnet 5.5** | chathub −1 / streamhub charged (unobservable) |
| claude-sonnet-5   | Sonnet 4.6 | **Sonnet 5** | free both |
| claude-auto       | GPT-5.6 (!) | Opus 5.5 | unobservable spend & model, don't ship |
| gpt-6-sol         | **GPT-6 reasoning** | GPT-6 reasoning | free both |
| gpt-6.1-sol       | GPT-6 reasoning | GPT-6 reasoning | free both |
| gpt-6.2-sol       | GPT-6 reasoning | GPT-6 reasoning | free both |
| gpt-6-think-deeper | **GPT-5.6 impostor** | GPT-5.6 impostor | avoid |

### What ships (bold = recommended picks)
- **claude-opus-4.8** — streamhub+included — free, unmetered daily driver.
- **claude-opus-5.5** — paid — real 5.5, finite daily Opus quota (exhausted in one
  working session on 2026-12-18; unobservable on streamhub, metered on chathub).
- claude-sonnet-5.5 — streamhub+paid — real 5.5, generous daily quota.
- claude-sonnet-4.6 — streamhub+included — free fallback.
- gpt-6-sol — chathub+included — free (pending §5 3× confirm).

### Explicitly excluded
- `claude-auto` (unobservable served model), `gpt-6-think-deeper` (GPT-5.6
  impostor), Fable/Astra/cowork/code (credit-billed), all of h2564.
