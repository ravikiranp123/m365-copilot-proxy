# Tool-affinity routing: one tool family per account

Status: plan (2026-12-21). Not implemented. Extends `multi-profile-reliability-plan.md`
§3–4 placement; does not change ownership, tool-result routing or the MCP wire.

Decided (2026-12-21): `M365_TOOL_AFFINITY_EXTEND=same-harness`, initial mode `prefer`,
cool-off 10 minutes.

## 1. Problem and evidence

- Microsoft's tool search is per **account + agent**, not per conversation. `tools/list`
  always returns only the conversation's own catalog, yet a second harness on the same
  agent makes the model pick the other harness's tools (`docs/hypotheses.md` F71.21:
  5/8 correct, 1/4 on the second user turn). Cache hints and soft rejection did not help.
- F71.20: one Hermes `/_internal/tool-prepare` on the owning worker broke the OMP thread's
  next turn ~3 minutes later. Microsoft's index keeps a foreign catalog for minutes.
- `ToolCatalogSync` (`packages/proxy/lib/tool-catalog-sync.ts`) currently prepares **every**
  observed catalog on **every** eligible profile sharing the agent, so it guarantees the
  mix this plan avoids.
- New-thread placement (`ManagedAutoPlacement.placeNewThread`) knows model, readiness,
  recharge, health and capacity, but nothing about tools.

Goal: a new conversation lands on a profile whose Microsoft-side tool index already holds
a compatible catalog, or on a profile with no catalog; never on one holding a conflicting
catalog. Budget/health routing still runs, inside the compatible set.

## 2. Definitions

**Tool signature** of a request: `Map<name, paramsHash>`, where `paramsHash` is a stable
hash of `function.parameters` only. `core` `toolFingerprint` hashes name + description +
schema, so it can't be used: descriptions carry per-session text (cwd, date, model).
Reuse the `canonical()` serializer from `tool-catalog-sync.ts` (move it to one shared
module; no second canonicalizer).

**Affinity identity**: `${email}/${agentId}`, the identity `ToolCatalogSync.drain()`
already computes. Profiles resolving to the same identity share one affinity. An identity
change (new account or agent) resets it.

**Affinity record** (per identity, gateway-owned, persisted):

```ts
interface ToolAffinity {
  harness?: string;                  // "omp" | "hermes" | "pi" | "opencode" | …
  tools: Record<string, string>;     // name → paramsHash (union of compatible catalogs)
  catalogIds: string[];              // exact catalogs seen (catalogOf ids, for prep)
  claimedAt: number;
  lastUsedAt: number;                // any turn on any thread with this affinity
  pinned?: boolean;                  // admin pin; never evicted
}
```

Stored in `tool-affinity-state.json` next to `tool-catalog-state.json`, written with the
same temp-file + rename `persist()` pattern. Not in `config/profiles.json`: the live
registry is user-owned and template merges don't migrate it.

**Harness label** (tiebreaker and display, never sufficient alone), first match wins:
1. `X-M365-Harness` header (set through the New API channel header override);
2. request metadata (`omp_request_class`, Pi's session metadata);
3. preserved `User-Agent` (New API replaces it unless the channel preserves it, F71.18);
4. tool-name signature table (e.g. `read_file`+`terminal`+`patch` → hermes).
Unknown is valid.

## 3. Ranking

For a request signature `R` and an identity's affinity `A`:

| Tier | Condition | Meaning |
|---|---|---|
| 0 exact | same names, same hashes | same harness and configuration |
| 1 subset | `R ⊆ A`, hashes equal | same harness with tools disabled, or a child/subagent |
| 2 extend | `R ⊃ A` on shared names, hashes equal, no conflicts, harness labels equal and known, union ≤ 256 | same harness with extra tools/MCP servers |
| 3 free | identity has no affinity | claim |
| 4 evictable | not pinned, no live or owned threads, `now − lastUsedAt ≥ cooldown` | reset and claim |
| × conflict | any shared name with a different hash, or extra tools without matching harness evidence | excluded |

Same name + same hash in two harnesses (OMP and Pi `read` if schemas match) is
compatible by design: a call built for one is valid for the other.

`M365_TOOL_AFFINITY_EXTEND=same-harness|never` (default `same-harness`). `never` sends any
extra tool to a new profile; it is order-dependent (a 7-tool subagent claiming first
pushes its 14-tool parent elsewhere) and exhausts profiles faster.

`M365_TOOL_AFFINITY_COOLDOWN_MS` default 600000. The observed contamination window is at
least 3 minutes (F71.20); "a couple of minutes" is the floor, not the default.

## 4. Placement

```mermaid
flowchart TD
  A[new thread / handoff / fallback relocation / side request with tools] --> B{tools?}
  B -- none --> P[existing placement]
  B -- yes --> C[signature + harness label]
  C --> L[placement lock]
  L --> D[readiness/model/recharge/health/capacity filters, unchanged]
  D --> E[keep best non-empty tier 0..4]
  E -- empty --> F{mode}
  F -- prefer --> P2[existing placement; log tool_affinity_conflict]
  F -- strict --> G[ensureCapacity reason=tool-affinity, retry once; else 503 Retry-After]
  E -- tier set --> H[least-loaded → scheduler, unchanged]
  H --> I[claim/extend/evict-reset affinity inside lock; persist]
  I --> J[queue catalog prep on that identity only]
```

- `placeNewThread` gains `affinity?: { rank(profile): number | undefined; commit(profile): void }`.
  `rank` runs after the existing filters and before least-loaded selection; `commit` runs
  inside `withPlacementLock`, so two new harnesses can't both claim one free profile.
- `placeWithCsvPool` passes `affinity` through. When placement is `none-eligible` because of
  tools only, it calls `managedUserPool.ensureCapacity` with a new reason `"tool-affinity"`;
  this turns a tool conflict into a new profile, as requested.
- Call sites in `packages/proxy/lib/managed-chat.ts`: threaded new placement, recharge
  handoff (`canHandoff`), fallback new placement, fallback relocation, and
  `isEphemeralSideChannel` requests that carry tools (OMP `btw` sends 11). Tool-less
  auxiliaries stay unfiltered.
- Explicit `profile/model` routes are honored. Mismatch: `X-M365-Tool-Affinity: conflict`
  header and an event in `prefer`; 409 `tool_affinity_conflict` in `strict`.
- Tool-result resumes and owned threads never re-place (unchanged).

`M365_TOOL_AFFINITY=off|prefer|strict`, default `prefer` for rollout.

## 5. Threads and catalog changes

- Store the request's family ID on `ManagedThreadRecord` (new optional field, durable
  store) and on `FallbackConversationBinding`. Every completed turn updates the affinity's
  `lastUsedAt`; live-thread counts come from the ownership store and active fallback
  bindings.
- A thread's catalog changes mid-thread (late MCP server, toggled tool): the thread never
  moves (parked calls live on the owning worker). Compatible changes extend the affinity;
  conflicting changes emit `tool_affinity_conflict` and do not rewrite the affinity.

## 6. Preparation

`ToolCatalogSync.drain()` prepares a catalog only on identities whose affinity lists its
`catalogId`. `commit` appends the catalog and schedules a drain for that profile. Other
profiles are never sent foreign catalogs. This also removes the N catalogs × M profiles
preparation turns.

## 7. Edge cases

| Case | Handling |
|---|---|
| Harness with tools disabled / subagent | tier 1 |
| Description-only drift | ignored (params-only hash) |
| Same name, different schema | conflict |
| Concurrent first requests from two harnesses | claim inside placement lock |
| Subset claims first, full set later | tier 2 with matching harness; else new profile |
| Unknown harness, extra tools | conflict → new profile |
| Two profiles, one account | shared identity, shared affinity |
| Agent ID / account change | affinity reset |
| Gateway restart | persisted state |
| Profile disabled/draining | existing `availableForNewThreads` check after ranking |
| Recharge handoff | same ranking, plus `excludingAccount` |
| Pool exhausted, all conflicting, none idle | `prefer`: degrade and log; `strict`: 503 |
| Union > 256 tools | excluded from tier 2 |
| Tool-less auxiliaries | unfiltered |

## 8. Work packages

| # | Change | Files | Gate |
|---|---|---|---|
| 0 | Hypothesis F71.27: affinity on ⇒ OMP + Hermes interleaved on two profiles give 0 wrong-harness rejections and 0 "Could not find tool" responses vs F71.21 baseline | `docs/hypotheses.md` | entry recorded |
| 1 | `toolSignature`, `paramsHash`, `rankAffinity`, `detectHarness`; shared `canonical` | `packages/proxy/lib/tool-affinity.ts`, `tool-catalog-sync.ts` | unit tests: tiers, description drift, ordering, conflicts |
| 2 | `ToolAffinityStore` (load, commit, extend, evict, reset on identity change) | `packages/proxy/lib/tool-affinity-store.ts` | unit tests with temp dir |
| 3 | Placement hook + lock-held commit; `ensureCapacity` reason `tool-affinity` | `managed-auto-placement.ts`, `managed-user-pool.ts`, `managed-chat.ts` | tests: claim race, compatible tier beats richer budget, strict 503, provisioning on conflict |
| 4 | Thread/binding family ID, `lastUsedAt`, mid-thread change handling | `proxy-lib/src/managed-thread-ownership.ts`, `managed-chat.ts` | ownership tests |
| 5 | Prep only on affiliated identities | `tool-catalog-sync.ts` | sync tests: no foreign catalog prepared |
| 6 | Modes, events, admin view (harness, tool count, last used), reset/pin actions | `server-profile-state.ts`, `routes/admin/*`, `managed-profile-controls.ts` | admin tests |
| 7 | Live: sequential, `M365_AVOID_THROTTLING=1 M365_DEBUG=1`, OMP + Hermes alternating, 3 user turns each, assert `parked (sdk)` → `completed (sdk)` on the owning CID | `.probe-runtime/tool-affinity/` | F71.27 result recorded |

Rollout: `prefer` on two profiles → `strict` after F71.27 passes. Rollback:
`M365_TOOL_AFFINITY=off` (the state file is ignored, not deleted).
