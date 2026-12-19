# Plan: truthful model reporting, transport policy, per-turn access telemetry

Goal: never be misled about which model/route actually served a turn, decide
transport sensibly, and get per-turn facts (agent? native MCP? streamhub vs
chathub? turn consumed?) **without restarting the profile you're on**.

Constraint (owner): stay close to upstream (`origin` = cramt). The fork is
already 26 commits / 173 files ahead. So: **prefer additive, low-core-touch
changes** — new fields on existing response metadata, new log lines, a new
opt-in profile-config block — over edits to the hot path in `session.ts` /
`handler.ts` orchestration.

---

## What the code already gives us (reuse, don't rebuild)

- `servedModel` is tracked per conversation (`handler.ts:203,888,1719`), and a
  model switch is already logged.
- `responseModel()` controls the `model` field returned to the harness
  (`handler.ts:2272`): it echoes the requested id **unless a fallback model
  answered**, in which case it names the one that actually answered. So the
  response's `model` is *mostly* truthful about fallback already.
- `buildUsage(...)` already assembles throttle, `contentOrigin`, `messageType`,
  `turnCount`, `metering`, tokens into the response `usage` object
  (`handler.ts:2268`). This is the natural carrier for per-turn telemetry.
- `Routing: tone=…, scenario=…, licenseType=…, transport=…` is logged every
  turn (`session.ts:643`). `agent=…` is logged in `model.ts:225`.
- Transport decision: `getTransport()` reads `M365_TRANSPORT` (global, default
  chathub); `STREAMHUB_MODELS` forces streamhub per-model (`claude-auto`);
  `getTransportForModel(model)` is the resolved answer (`copilot.ts:548-565`).

Most of what the owner wants is **surfacing facts the proxy already computes**,
not new computation.

---

## Point 1 — "don't lie about the model I'm using"

The real exposure isn't fallback (already truthful) — it's the **silent GPT-5
override** (chathub + agent demotes Claude / `*_Reasoning` tones to GPT-5) and
**scenario→model** (Opus 4.8 vs 5.5 on the same `claude-opus` tone). The
response `model` field echoes what you *asked for*, which can differ from what
*served*.

### MUST do
1. **Add a truthful route block to `usage`** (additive; harness ignores unknown
   keys, and it's visible in logs/raw responses). Proposed shape:
   ```jsonc
   "x_m365_route": {
     "requested_model": "claude-opus-5.5",
     "tone": "Claude_Opus",
     "scenario": "OfficeWebPaidCopilot",   // reveals included-vs-paid → 4.8 vs 5.5
     "transport": "chathub",
     "agent": "attached" | "none" | "dropped_streamhub" | "dead_fallback_agentless",
     "native_mcp": "used" | "unavailable" | "n/a",
     "content_origin": "3PDeclarativeAgent" | "DeepLeo" | "BotConnection" | …,
     "turn_consumed": true,                 // currently hardcoded false for streamhub (unobservable, not free)
     "budget": { "key": "ClaudeOpusQueryDaily", "remaining": 39 } | null
   }
   ```
   Source every field from values the proxy already has (routing, contentOrigin,
   metering). One assembly point, in `buildUsage`.

### MUST check (can't be derived, needs a probe)
2. **Can we detect the GPT-5 override per-turn?** `contentOrigin` tells us the
   agent answered (`3PDeclarativeAgent`), not which model it became. The only
   known detector is self-ID. Check whether any wire field (`gptIdentifiers`,
   `compliantAgentName`, service version) distinguishes real-tone vs
   GPT-5-substituted on an agent turn. If yes → surface it in `x_m365_route`. If
   no → `x_m365_route` must flag `agent=attached` on a tone-sensitive model as
   `model_possibly_overridden: true` (honest about the uncertainty) rather than
   claim the requested model.

---

## Point 2 — fixed transport vs proxy-decided

**Recommendation: proxy-decided per model, with an explicit override — not a
global fixed value.** Rationale from the code:

- Transport is **not** a free knob: multi-turn native MCP **only works on
  chathub** (streamhub loses tools on turn ≥1, F8666); `claude-auto` is
  **forced** streamhub regardless (`STREAMHUB_MODELS`); the agent is **dropped**
  on streamhub (F144). So the "right" transport is a property of *the model +
  what you want from it*, which the proxy already knows better than a global env.
- A single global `M365_TRANSPORT` is a footgun: set it to streamhub for the
  free-Opus trick and you silently break native MCP on every other model.

### MUST do
3. Introduce a **per-model transport policy** resolved by the proxy:
   - native-agent models (opus, gpt-6-sol) → **chathub** (forced; refuse/warn if
     overridden to streamhub, so native MCP can't silently break).
   - `claude-auto` and agent-less models where streamhub is wanted → streamhub.
   - Keep `M365_TRANSPORT` as a *last-resort* override, but log loudly when it
     contradicts the model's safe transport.
   This is mostly codifying `getTransportForModel` + a guard; low core-touch.

### MUST check
4. Confirm the single-turn streamhub strategy's turn-0 persistence through the
   proxy (does answering an in-band `ask` keep `turnCountServer=0` and the budget
   flat, or does the proxy open turn 1?). This decides whether "streamhub
   single-turn" is a first-class policy or a manual mode. Probe:
   `streamhub-multiturn-probe` variant feeding the tool result in-band.

---

## Point 3 — per-turn access logs (how a model was *actually* reached)

The facts wanted — agent used? native MCP called? streamhub/chathub? turns
consumed? — are all already computed; they're just scattered across `log.info`
lines and not collected per turn.

### MUST do
5. **One structured access-log line per turn**, emitted at turn settle, with a
   stable prefix so it's greppable and parseable:
   ```
   [access] profile=ato model=claude-opus-5.5 tone=Claude_Opus scenario=paid \
            transport=chathub agent=attached native_mcp=used turn_consumed=true \
            budget=ClaudeOpusQueryDaily:39 content_origin=3PDeclarativeAgent \
            tool_calls=2 cid=… elapsed_ms=7200
   ```
   Same data as `x_m365_route` (point 1), so build the object once and both log
   it and attach it to `usage`. Gate behind `M365_ACCESS_LOG=1` (default on under
   `M365_DEBUG=1`) to avoid noise.
6. **Make it per-profile addressable** so you can inspect one profile without
   touching the one you're on (point: the new profile-config block, below).

---

## The profile-config addition (owner's idea — the right shape)

Add an **opt-in observability block** to a profile in `config/profiles.json`
(gitignored already). It changes only that profile's worker env at next (re)start
of *that* profile — never the one you're actively using. Proposed:
```jsonc
"t10011": {
  "port": 4144,
  "dataDir": "…",
  "observe": {                 // NEW, optional
    "accessLog": true,         // emit the [access] line (M365_ACCESS_LOG=1)
    "routeInUsage": true,      // attach x_m365_route to responses
    "probeTransport": "auto"   // or pin for diagnosis without global M365_TRANSPORT
  }
}
```
- Maps to per-profile env in `buildManagedWorkerEnv` (the existing isolation
  seam). A dedicated **"observer" profile** (e.g. a spare premium account) can
  run with full telemetry on while your working profile runs clean.
- **Key property:** turning observation on for profile B is a B-only restart; the
  profile you're coding on (A) is untouched. Satisfies "without bringing down the
  profile I'm on."

### MUST check
7. Confirm `buildManagedWorkerEnv` passes through an arbitrary nested `observe`
   block (today it whitelists specific keys). If it strips unknown keys, add
   `observe.*` → `M365_ACCESS_LOG` / `M365_ROUTE_IN_USAGE` / `M365_PROBE_TRANSPORT`
   mapping. Small, additive, isolated to proxy-lib worker env.

---

## Divergence budget

- Core-touch is deliberately minimal: one assembly fn (`buildRouteInfo`) feeding
  two sinks (log line + `usage` key), a transport guard that mostly wraps
  existing `getTransportForModel`, and an env passthrough. No orchestration
  rewrite, no new fallback logic (owner wants NO auto-fallback).
- Everything heavier (premium-tier routing, pool exhaustion) stays in **proxyctl
  + config**, out of upstream core — tracked separately.

## Sequence

1. Fix the `335ee9c` defects first (`scenario`→`tier`, kill `.d.mts` drift):
   small, reduces smell, touches the file the observer work extends.
2. `buildRouteInfo` + `[access]` log + `x_m365_route` in `usage` (points 1,3,5).
3. `observe` profile-config block + env passthrough (point 6, check 7).
4. Transport policy guard (point 2/3).
5. Probes for the two unknowns: GPT-5-override detectability (check 2) and
   streamhub turn-0 persistence (check 4).

## Open questions for the owner

- A. GPT-5-override: if undetectable per-turn, is "flag as possibly-overridden"
  acceptable, or do you prefer to **refuse** the agent on tone-sensitive models
  (never risk GPT-5, lose native MCP on those) — the structural prevention we
  discussed?
- B. Transport guard: hard **refuse** streamhub on native-agent models, or just
  **warn** and proceed?
- C. `x_m365_route` in `usage`: always on, or only under the `observe` block?
  (Always-on is simplest and harness-safe; observe-gated is quieter.)
