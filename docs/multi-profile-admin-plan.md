# M365 Copilot Multi-Profile, Multi-User, Scheduling, and Admin Plan

> **Historical roadmap; not current setup or implementation guidance.** The active [multi-account recovery plan](../multi-profile-recovery-plan.md) supersedes the implementation order, security model and release criteria below. The current managed topology is an unauthenticated, loopback-only gateway and loopback-only workers for one trusted local operator. Ownership is keyed by the stable client `threadId` alone, not by caller/API-key identity; no Pi extension is planned. Caller API keys, per-caller ACLs, private worker tokens, publicly reachable admin mutations and the multi-user model below are **superseded proposals**, not features to ship. Preserve the older proposals and results here only as design history.

## Current decision (supersedes the proposals below)

- Run isolated StreamHub worker processes behind the managed local gateway, all bound to `127.0.0.1`. Do not put a reverse proxy, tunnel or public listener in front of them: local access can spend account quota and a thread ID is not a secret.
- Fixed profile-prefixed model IDs route explicitly; auto chooses a healthy eligible profile only for a new bare-model thread. All continuations resolve the same `threadId` to one profile and exact upstream session/conversation IDs; conflicting model/profile/backend changes fail instead of replaying or migrating.
- Managed chat requires a stable `X-M365-Thread-ID` header on every turn. Do not infer ownership from `user`, `prompt_cache_key` or opening prompt, and do not add a Pi extension to manufacture it. Clients unable to send the header use legacy direct mode until a supported integration exists.
- Limit administration to loopback read-only redacted diagnostics; process/config changes use the local CLI. All API-key authorization, per-caller permissions, private worker credentials and mutation/UI sign-in steps elsewhere in this file are superseded historical alternatives.

## Direction

Use `ravikiranp123/profiles-on-main` as the account/profile foundation.

Use `M365-Copilot2API` as a behavioral/reference implementation for account
health, scheduling, multi-user isolation, administration, telemetry, and
operational UX. Do not transplant its Go architecture wholesale.

Do not make PKCE a prerequisite. Prior PKCE work exposed security behavior we
were not comfortable bypassing, and M365-Copilot2API itself has substantial
historical churn around PKCE callback, redirect, tenant, state/verifier, and
refresh-token handling.

Authentication must remain pluggable and independently reviewable.

## Existing profiles-on-main foundation

Already implemented:

- profile configuration
- JSON schema and example
- namespaced model IDs
- per-profile proxies
- profile-aware routing
- profile CLI
- profile and route-target tests

Key files:

- `config/profiles.example.json`
- `config/profiles.schema.json`
- `packages/proxy-lib/src/profiles.ts`
- `packages/proxy/lib/route-target.ts`
- `scripts/profiles.ts`

Finish/reconcile this work with current `main` before adding another account
abstraction.

## P0 — typed profile health

Track per profile:

- enabled/disabled
- authentication health
- last success/failure
- normalized failure category
- consecutive failures
- cooldown-until
- Retry-After
- active requests
- request count
- model/capability availability
- proxy health independently from M365 account health

Suggested normalized failures:

```ts
type ProfileFailure =
  | "auth_expired"
  | "auth_denied"
  | "rate_limited"
  | "quota_exhausted"
  | "upstream_overloaded"
  | "first_token_timeout"
  | "transport"
  | "proxy";
```

Borrow semantics from M365-Copilot2API's account-health work, especially its
401/403/429/503 distinction, Retry-After handling, cooldown recovery, and
account-vs-proxy isolation.

## P0 — safe scheduling

Only freely schedule a profile when establishing a new upstream conversation.

Required invariant:

```text
new conversation
      |
      v
eligible healthy profiles
      |
      v
select profile A
      |
      v
pin conversation to profile A
      |
      +--> every later turn stays on A
```

Do not silently move an established M365 conversation to another user, tenant,
or profile unless experimentally proven safe.

For new conversations support:

- explicit profile
- API-key/user bindings
- health-aware selection
- round robin / least-recently-used
- cooldown exclusion
- first-token-timeout failover before meaningful output

Useful M365-Copilot2API references include account scheduling, jittered
selection, Retry-After cooldown, first-token timeout, unusable-sticky-account
handling, and per-account concurrency limits.

## P0 — multi-user authorization

Separate caller identity from M365 identity.

Example:

```text
API key ravi
  -> work-primary, work-secondary

API key automation
  -> automation-profile

API key guest
  -> shared-limited
```

Persist conversation ownership across:

- client/API-key identity
- profile identity
- upstream conversation ID
- model
- created timestamp
- last activity

Never leak conversations, credentials, profile routing, or admin data between
API-key identities.

M365-Copilot2API's API-key/account binding and per-key session isolation are
useful behavioral references.

## P0 — operational API

Create a stable backend API before building the UI.

### Accounts/profiles

- list
- enabled/disabled
- auth status
- health
- cooldown
- model/capability availability
- test/probe
- reload credentials
- clear transient cooldown
- proxy assignment

### Conversations

- owning client/API key
- profile
- upstream conversation ID
- model
- created/last activity
- active/completed status
- terminate persisted conversation

### Metrics

- request/success/error totals
- failures by normalized class
- TTFB p50/p95
- total latency p50/p95
- requests per profile
- active/cooldown/auth-expired profiles
- retries/failovers
- active conversations

## P1 — web admin console

Build on the operational API.

Initial pages:

1. Dashboard
2. Accounts/profiles
3. Conversations
4. Request/error log
5. Configuration

Useful M365-Copilot2API ideas:

- account search/filter
- cooldown/rate-limit warnings
- account probe
- enable/disable
- recent requests
- usage trends
- latency
- model testing
- conversation detail
- admin audit events

Do not copy insecure/default-password bootstrap behavior.

## P1 — first-token timeout failover

For a new conversation only, if a selected account establishes transport but
never produces meaningful first output within the configured threshold, mark
the failure appropriately and try another eligible profile.

Do not perform this kind of failover after conversation state has become bound.

## P1 — connection prewarming experiment

M365-Copilot2API reports large improvements from WebSocket prewarming/pooling,
but current M365 Copilot StreamHub may already remove some or all of that need.

Benchmark before porting:

- cold TTFB
- warm TTFB
- second-turn TTFB
- idle cost
- reconnect behavior
- account/profile isolation

Connection pools must never cross account/tenant/profile boundaries.

## Authentication

Use an interface such as:

```ts
interface CredentialProvider {
  acquireToken(resource: Resource): Promise<Token>;
  health(): Promise<CredentialHealth>;
}
```

Initially enable only authentication paths already validated in this project.

PKCE remains experimental until independently security-reviewed. Never bypass
Conditional Access, MFA, tenant restrictions, browser protections, or safe
token storage simply to make PKCE succeed.

## Do not port from M365-Copilot2API by default

- OpenAI/Anthropic protocol translation when New API already owns it
- prompt-emulated tool calling
- old ChatHub client code
- PKCE implementation
- image behavior already superseded by this project

## StreamHub benchmark-first rule

A significant amount of local work historically solved ChatHub-era problems.
Current upstream has moved toward StreamHub.

For every old workaround:

1. identify the original failure;
2. reproduce the smallest workload on current `main`;
3. measure current behavior;
4. compare against the local implementation;
5. retain code only when a current gap is demonstrated.

Classify each feature:

- **KEEP** — current main demonstrably fails and local code fixes it
- **SIMPLIFY** — problem remains, but old implementation carries obsolete logic
- **UPSTREAM SOLVED** — remove local implementation
- **MOVE OUT** — New API/harness now owns the concern
- **UNPROVEN** — historical failure has not been reproduced against current main

## Benchmark matrix

Compare current main and the candidate profile/local work using identical
account, model, prompt, and network conditions.

### Basic requests

- first turn
- streaming
- multi-turn
- model selection
- reasoning output

### Sessions

- reuse
- idle/TTL expiry
- concurrent requests
- locking
- reseed/reconnect
- model change

### Tools

- one tool
- repeated tools
- parallel tool requests
- tool-result continuation
- user steering on a tool-result turn

### Attachments

- image input
- tool-result image
- document/file
- unreadable attachment
- repeated attachments

### Abort/concurrency

- disconnect before first token
- disconnect while streaming
- queued cancellation
- concurrent conversations

### Context

- normal context
- near limit
- actual context-limit failure
- recovery/reseed

Determine whether compaction belongs in this proxy at all if New API/harness
already owns it.

### Failure/recovery

- content filtering
- transient network failure
- 429
- 503
- auth expiry
- stale endpoint/token
- fallback environment

### Performance

Measure:

- cold TTFB
- warm TTFB
- total turn latency
- second-turn latency

Do not compare measurements collected through different accounts or at
materially different times.

## Dependency-ordered implementation plan

This sequence is grounded in the current profiles-on-main foundation and current StreamHub/SessionPool architecture. Each layer must keep the previous layer's focused tests green before the next layer begins. Live probes are sequential only and are recorded in `docs/hypotheses.md` with falsification criteria and evidence.

### Phase 1 — validate and refine the profiles foundation

- **Invariants/interfaces:** `ProfileConfig` remains one M365 identity per proxy process; credentials/MSAL/browser/log state never crosses `dataDir`; `<profile>/<model>` is split only for known profiles; explicit `m365/<profile>/<model>` remains supported; bare models remain local; cross-profile forwarding is explicit.
- **Dependencies:** none.
- **Affected:** `packages/proxy-lib/src/profiles.ts`, `packages/proxy-lib/src/profiles.test.ts`, `packages/proxy/lib/route-target.ts`, `packages/proxy/lib/route-target.test.ts`, `config/profiles.schema.json`, `config/profiles.example.json`, `scripts/profiles.ts`.
- **Focused tests:** profile parsing/data-dir/default resolution plus route-target local/forward/unknown/model-filter cases.
- **Local proof:** registry validation, unique/valid ports and profile names, model routing, default resolution, isolation-path construction, no accidental secret-bearing defaults.
- **Live M365:** only a minimal sequential smoke of two configured identities if available; not required to prove pure routing.
- **Acceptance:** malformed or ambiguous registry state fails clearly; no profile can inherit another profile's credentials/agent state; all existing profile/route tests pass.
- **Failure/security:** duplicate ports, invalid names/ports, relative secret paths, unknown explicit profile, env leakage, forwarding loops.
- **Hypotheses/probes:** H-MP1: current process-per-profile isolation is sufficient for the scheduler/admin layers. Probe with two sequential profile health/model calls; never parallelize M365 turns.

### Phase 2 — typed profile/account health

- **Invariants/interfaces:** introduce typed `ProfileHealth` separate from proxy liveness; health state is profile-scoped; timestamps/counters are monotonic observations, not credential state. Normalized failures begin with `auth_expired`, `auth_denied`, `rate_limited`, `quota_exhausted`, `upstream_overloaded`, `first_token_timeout`, `transport`, `proxy`.
- **Dependencies:** Phase 1 profile identity/config.
- **Affected:** new proxy-lib health module/tests; narrow hooks in `handler.ts`/access to existing typed upstream results; profile config/schema only for enabled state if configuration-backed.
- **Focused tests:** failure classification, Retry-After parsing, consecutive-failure reset, active-request accounting, cooldown expiry, proxy-health vs account-health separation.
- **Local proof:** deterministic state transitions from synthetic typed outcomes.
- **Live M365:** mapping of real auth/throttle/quota/transport response shapes requires sequential probes; do not manufacture failures that burn fresh conversations unnecessarily.
- **Acceptance:** every request outcome maps to exactly one typed success/failure transition; an unhealthy proxy is distinguishable from an unhealthy M365 account.
- **Failure/security:** never expose token/credential/error payload secrets; unknown upstream failures become a conservative typed class without disabling unrelated profiles.
- **Hypotheses/probes:** H-MP2: current StreamHub `request_end`/error/result data is sufficient to classify account health without ChatHub-era heuristics.

### Phase 3 — caller/API-key → allowed-profile authorization

- **Invariants/interfaces:** caller identity and M365 profile identity are distinct; authorization returns an immutable allowed-profile set; explicit profile selection outside the set is rejected before forwarding/upstream contact; admin identity is separate from ordinary callers.
- **Dependencies:** typed profiles and enabled/health metadata.
- **Affected:** `packages/proxy-lib/src/access.ts`, request context/API-key config, profile routing boundary, focused access tests.
- **Focused tests:** unknown key, key with one/many/no profiles, explicit allowed/denied profile, bare-model policy, no cross-key session access.
- **Local proof:** authorization matrix and zero-upstream-call denial.
- **Live M365:** none required.
- **Acceptance:** a caller cannot address, enumerate, or forward to a profile outside its binding.
- **Failure/security:** constant-policy denial response, avoid profile-name existence oracle where practical, no API keys in logs/events.
- **Hypotheses/probes:** H-MP3: existing bearer/x-api-key access surface can carry a stable caller id without changing OpenAI request bodies.

### Phase 4 — eligible-profile scheduler for NEW conversations

- **Invariants/interfaces:** scheduler runs only when SessionPool is creating a new conversation; candidates = authorized + enabled + proxy-available + account-eligible + model-capable + not cooling down; explicit authorized profile wins; deterministic round-robin/LRU state is profile-level and testable.
- **Dependencies:** Phases 2–3.
- **Affected:** new scheduler module/tests; SessionPool creation boundary; route/forwarding integration.
- **Focused tests:** candidate filtering, fairness, cooldown exclusion, explicit profile, no eligible profile, concurrent bookkeeping without concurrent live probes.
- **Local proof:** deterministic selection under fake clock/state.
- **Live M365:** one-profile-at-a-time smoke proving selected profile actually serves the requested model.
- **Acceptance:** only NEW conversations invoke selection; N eligible profiles receive selections according to the documented policy; zero eligible profiles yields a typed error without leaking identities.
- **Failure/security:** disabled/unauthorized profiles never enter candidate list; scheduler state cannot override caller authorization.
- **Hypotheses/probes:** H-MP4: LRU or round-robin is adequate before adding jitter; benchmark only if observed throttling correlates with deterministic selection.

### Phase 5 — sticky conversation/profile ownership

- **Invariants/interfaces:** conversation ownership stores caller id, profile id, upstream conversation id, model, creation/last-activity and status; continuation uses the owner profile regardless of scheduler preference/health; never silently migrate an established conversation to another M365 identity. Existing same-profile `SessionPool` replay/newConversation behavior remains valid.
- **Dependencies:** scheduler and authorization.
- **Affected:** `SessionPool` conversation state/indexing, request routing, ownership store/tests.
- **Focused tests:** same caller continuation sticks; second caller cannot claim it; unhealthy owner returns typed failure rather than migration; model replay within the SAME profile remains allowed where existing behavior requires it.
- **Local proof:** ownership/routing decisions and isolation.
- **Live M365:** sequential two-turn continuity on one profile; no cross-identity migration experiment unless separately justified and logged.
- **Acceptance:** profile id never changes for an established ownership record; every continuation is authorized against both caller and owner.
- **Failure/security:** stale/terminated ownership, caller-key rotation, process restart/persistence semantics, owner cooldown, conflicting fingerprints.
- **Hypotheses/probes:** H-MP5: current client session keys/fingerprints provide enough stable identity to bind ownership without inventing an OpenAI protocol field.

### Phase 6 — typed failure/cooldown policy

- **Invariants/interfaces:** policy consumes typed failures, never raw prose; `Retry-After` wins when trustworthy; cooldown applies to new-conversation eligibility only and does not authorize migration of sticky conversations; success can recover transient health according to explicit rules.
- **Dependencies:** health + sticky ownership.
- **Affected:** health/policy modules, scheduler eligibility, handler outcome hooks.
- **Focused tests:** 401/403/429/503/transport mappings represented by typed fixtures, cooldown timing, Retry-After, success recovery, auth failures not treated as rate limits.
- **Local proof:** all state transitions under fake time.
- **Live M365:** confirm only naturally encountered real failure shapes; respect quota rules.
- **Acceptance:** scheduler excludes a newly cooling profile until expiry; sticky conversations remain pinned and surface the owner failure.
- **Failure/security:** malicious/absurd Retry-After bounds; clock jumps; failure storms; unknown failure must not globally poison all profiles.
- **Hypotheses/probes:** H-MP6: StreamHub outcome codes plus HTTP/auth failures distinguish the proposed classes; split classes only when evidence requires it.

### Phase 7 — metrics/event model

- **Invariants/interfaces:** append-oriented typed events contain caller/profile/conversation correlation IDs but never credentials/API-key material; aggregate request/success/error, failure class, TTFB, total latency, profile usage, retries/failovers and active conversations.
- **Dependencies:** stable health/ownership/failure vocabulary.
- **Affected:** new event/metrics modules/tests and minimal instrumentation at auth, scheduling, request start/first meaningful output/end.
- **Focused tests:** event schema, counter/gauge transitions, percentile source samples, redaction, exactly-once terminal request event.
- **Local proof:** deterministic event sequences from synthetic requests.
- **Live M365:** validate timestamp placement against one sequential streamed turn.
- **Acceptance:** metrics reconcile with emitted events in tests and contain no secrets.
- **Failure/security:** bounded retention/cardinality; caller/API-key values must be opaque IDs; event sink failure cannot fail chat serving.
- **Hypotheses/probes:** H-MP7: “first meaningful output” can be defined at the proxy boundary consistently across StreamHub text/reasoning/tool calls.

### Phase 8 — admin API

- **Invariants/interfaces:** stable typed backend API over the above services; admin authorization required before any profile/conversation detail; mutations audited. Endpoints cover profile list/state/probe/reload/clear-cooldown, conversations/list/terminate, metrics/events.
- **Dependencies:** Phases 2–7.
- **Affected:** proxy-lib admin service/router plus Nitro routes; access policy; tests.
- **Focused tests:** auth first, schema/status codes, enable/disable, clear transient cooldown, safe probe, conversation termination, pagination/filtering/redaction.
- **Local proof:** all endpoints except live account probe/reload effects.
- **Live M365:** explicit admin probe only, sequential.
- **Acceptance:** no unauthenticated admin data; every mutation emits audit event; API is sufficient for UI without reading filesystem secrets.
- **Failure/security:** CSRF/origin policy for browser use, SSRF-free probes, no credential return values, race-safe state mutation.
- **Hypotheses/probes:** H-MP8: existing Nitro + framework-free handler split supports a shared admin service without duplicating policy.

### Phase 9 — admin web UI

- **Invariants/interfaces:** UI consumes only admin API; no filesystem/token access; clear distinction between proxy liveness and M365 account health.
- **Dependencies:** stable Phase 8 API.
- **Affected:** standalone proxy admin route/assets/components and UI tests.
- **Focused tests:** dashboard, profile filtering/status/cooldown, conversations, request/error log, configuration; destructive actions require explicit UI confirmation.
- **Local proof:** UI against deterministic API fixtures plus browser smoke.
- **Live M365:** optional visual smoke against real status, no bulk probe.
- **Acceptance:** all P1 pages work through API; warnings identify disabled/auth/cooldown states; no secret values enter DOM/network payloads.
- **Failure/security:** XSS from notes/upstream messages, CSRF, admin-session leakage, accidental probe storms.
- **Hypotheses/probes:** H-MP9: server-served small admin UI is sufficient; avoid introducing a new application framework until interaction complexity proves it necessary.

### Phase 10 — benchmark first-token-timeout failover before adoption

- **Invariant under test:** failover is permissible only before meaningful output and only for an unbound NEW conversation; a failed candidate must not become the persisted owner.
- **Dependencies:** scheduler, ownership, typed failures, metrics.
- **Affected if proven:** scheduler attempt lifecycle and timeout policy; otherwise benchmark/probe docs only.
- **Focused tests:** synthetic timeout before output can switch candidate; any text/reasoning/tool output forbids switch; cancellation cleans the failed attempt.
- **Local proof:** state machine and deterministic synthetic latency.
- **Live M365:** sequential benchmark with generous spacing; compare no-failover baseline against candidate thresholds under identical account/model/time conditions. Never manufacture thread storms.
- **Acceptance to adopt:** measurable reduction in user-visible failed NEW conversations without identity leakage, duplicate output, extra bound conversations, or material throttle cost. Record sample size/TTFB distribution before choosing a timeout.
- **Failure/security:** duplicate upstream turns, late output after switch, cancellation race, all candidates fail.
- **Hypotheses/probes:** H-MP10 remains UNPROVEN until benchmark data shows benefit.

### Phase 11 — benchmark StreamHub prewarming before adoption

- **Invariant under test:** no connection/socket/token state may cross profile/account/tenant boundaries; current `CopilotSession.chat()` opens a fresh WebSocket per turn while preserving session/conversation IDs.
- **Dependencies:** metrics and stable scheduler/ownership.
- **Affected if proven:** core StreamHub connection lifecycle plus profile-scoped pooling; otherwise benchmark/probe docs only.
- **Focused tests:** cold/warm/second-turn TTFB, idle expiry, reconnect, abort, profile isolation and resource cleanup.
- **Local proof:** pool keying/isolation and cleanup if an implementation is warranted.
- **Live M365:** sequential comparable runs only; same account/model/prompt/network window; record cold/warm/second-turn distributions and idle cost.
- **Acceptance to adopt:** statistically credible TTFB improvement large enough to offset idle sockets/reconnect complexity, with zero cross-profile reuse and no continuity regression.
- **Failure/security:** stale token/socket, tenant crossing, socket leaks, server idle policy, cancellation interactions.
- **Hypotheses/probes:** H-MP11: StreamHub may have removed the old connection-establishment bottleneck; default classification is UNPROVEN, not KEEP.

### Narrow lifecycle audit — `../m365-copilot-openai-proxy`

The requested sibling repository is not present in this worktree's parent (confirmed during the planning pass), so no behavioral claims are inferred from it. When/if available, audit it read-only and compare behavior, not code, against current StreamHub.

| Case | Current-StreamHub regression target | Local proof | Live requirement |
|---|---|---|---|
| cancellation before/after first output | AbortSignal sends StreamHub stop and settles iterator/socket once | fake WS + handler abort tests | one sequential cancel probe only if local semantics differ from documented capture |
| downstream disconnect | request signal abort propagates to active M365 turn | fetch/handler disconnect simulation | optional |
| upstream disconnect | iterator terminates with typed transport failure; request bookkeeping decrements | fake WS close/error | only if real shape unknown |
| tool-turn interruption | interrupted buffered tool turn cannot leak partial call or fabricate completion | handler streaming/tool fixture | optional |
| continuity after failure | same profile remains owner; recover/replay follows existing SessionPool rules, never another identity | SessionPool regression | sequential follow-up when protocol semantics are uncertain |
| resource cleanup | socket/listeners/timers/active counters settle exactly once on success/error/abort | fake timers/WS | none unless a leak is suspected |

Prefer adding these cases to current `session-streamhub.test.ts` / handler tests over copying any ChatHub-era lifecycle code.

### Review/commit discipline

Each phase is one dependency layer and should remain independently reviewable. Before each behavioral edit, add/update its falsifiable hypothesis in `docs/hypotheses.md`; after the final edit in that layer, run only the focused tests above plus the package build/type check that covers changed interfaces. Live tests are opt-in, sequential, and used only when local fixtures cannot establish an upstream fact. Do not merge to `main` or `integration`.

## Historical implementation order

1. Reconcile `profiles-on-main` with current main.
2. Benchmark current StreamHub behavior.
3. Delete/simplify historical workarounds shown unnecessary by the benchmark.
4. Add typed profile health.
5. Add sticky conversation ownership.
6. Add health-aware new-conversation scheduling.
7. Add API-key/user profile authorization.
8. Add metrics/event ledger.
9. Add admin API.
10. Add web admin console.
11. Evaluate first-token failover.
12. Evaluate connection prewarming.
13. Consider additional credential providers only after the core profile model
    is stable.

---

## Current direction after StreamHub cleanup

### Baseline

The implementation baseline is current `cramt/m365-copilot-proxy` `origin/main`.

Do not resurrect or rebase the old pre-StreamHub tool-calling, MCP-sidecar, account-profile, or experimental branches. They diverged before substantial upstream StreamHub work and are historical reference only.

The current feature branches that matter are:

- `ravikiranp123/profiles-on-main`
  - clean profile implementation directly on current upstream
  - one M365 identity per proxy process
  - isolated credentials, MSAL cache, logs, and data directories
  - `<profile>/<model>` model addressing
  - cross-profile request forwarding
  - per-profile model filtering
  - profile CLI
  - optional existing Copilot Studio agent pinning with `M365_AGENT_ID`
- `ravikiranp123/prose-supervisor`
  - separate harness/prose-supervision experiment
  - evaluate independently
  - not part of the profile/account-management architecture

`M365-Copilot2API` is a design/reference source for account-management features. Its ChatHub/protocol implementation is not something to port because current `cramt` StreamHub remains the protocol authority.

## Target architecture

```text
cramt current main
        |
        v
     profiles
        |
        +----------------------+----------------------+
        |                      |                      |
        v                      v                      v
 profile health       API-key/profile auth      metrics/events
        |
        v
    scheduler
        |
        +----------------------+
        |                      |
        v                      v
 cooldown/failure       first-token failover
      policy             (new conversations only)

metrics/events
        |
        v
    admin API
        |
        v
   admin web UI
```

Authentication is deliberately separate:

```text
CredentialProvider
  |
  +-- existing validated M365 authentication
  |
  `-- PKCE (optional future experiment only)
```

Profiles, scheduling, authorization, health, and administration must not depend on PKCE.

## Features to retain/build

### P0 — Profiles foundation

Use `ravikiranp123/profiles-on-main` as the base.

Keep:

- one isolated M365 identity per proxy process
- profile registry
- namespaced model IDs
- cross-profile routing
- model filtering
- profile CLI
- isolated credentials/cache/data/log directories
- configured `M365_AGENT_ID` pinning

### P0 — Profile/account health

Add explicit per-profile operational state:

- enabled / disabled
- authenticated / expired
- healthy / unhealthy
- cooldown deadline
- last failure and typed failure class
- request count
- failure count
- entitlement/model availability where discoverable

Health failures must affect the relevant profile, not globally poison the proxy.

### P0 — Safe scheduler

For a new conversation:

1. determine which profiles the caller may use
2. remove disabled, unhealthy, incompatible, or cooling-down profiles
3. select an eligible profile
4. bind the conversation to that profile
5. keep subsequent turns pinned to the same M365 identity

Initial scheduling policies can be:

- round-robin
- least-recently-used

Do not silently migrate an established conversation between M365 identities.

### P0 — User/API-key profile authorization

Support bindings such as:

```text
API key "ravi"
  -> work-primary
  -> work-secondary

API key "automation"
  -> service-profile

API key "limited-user"
  -> limited-profile
```

The scheduler may only choose from profiles authorized for that caller.

This is the preferred foundation for multi-user operation.

### P0 — Typed failures and cooldowns

Represent failures explicitly rather than route based on arbitrary exception strings.

Useful classes include:

- authentication expired
- authentication denied
- entitlement denied
- rate limited / HTTP 429
- quota exhausted
- upstream overloaded
- first-token timeout
- transport failure
- local profile-proxy failure

A `Retry-After` or equivalent upstream signal should become profile-specific cooldown state.

### P0/P1 — Admin API and web console

Expose:

- profiles/accounts
- enabled/disabled state
- authentication state
- health
- cooldown state
- entitlement/model availability
- request counts
- recent failures
- API-key/profile bindings
- active conversations and their owning profiles
- routing/failover activity
- latency/TTFB
- profile probe/reload controls

Useful operations:

- enable/disable profile
- probe profile
- clear an administrative cooldown where safe
- reload credentials/configuration
- inspect active conversation ownership
- terminate persisted conversation state where supported

The admin UI should consume the same stable admin API used by automation.

### P1 — Metrics

Track at minimum:

- request count
- successes/failures
- failures by typed reason
- requests per profile
- active conversations
- profile cooldowns
- authentication failures
- scheduler selections
- failover attempts
- TTFB p50/p95
- total latency p50/p95

### P1 — First-token timeout failover

Evaluate this only for creation of a new conversation.

If an eligible profile accepts a request but never produces the first useful response within an evidence-based timeout, another eligible profile may be tried.

Do not perform this kind of transparent profile failover after conversation identity has been established.

### P1/P2 — Connection prewarming/pooling

`M365-Copilot2API` provides useful prior art for connection prewarming and latency reduction.

Do not port it blindly.

Benchmark current StreamHub first:

- cold TTFB
- warm TTFB
- connection/setup cost
- profile switching cost
- resource use for multiple idle profiles

Only add prewarming if current StreamHub measurements show a material benefit.

All warm connections must remain strictly identity/profile isolated.

## Features and approaches not to bring back

### PKCE as the authentication foundation

Do not make PKCE a dependency of profiles or multi-user support.

Previous attempts raised security/operational concerns and were not trustworthy enough to make foundational.

If revisited, PKCE must be an optional `CredentialProvider` implementation with its own threat/security review.

### Old M365 protocol code from M365-Copilot2API

Do not port:

- its ChatHub implementation
- its protocol/session implementation
- old model-routing assumptions that current StreamHub supersedes

Current `cramt` StreamHub remains authoritative.

### Old local MCP/tool experiments

Do not revive:

- the old MCP sidecar
- the pre-StreamHub collaborative tool branches
- apply-patch/tool-request/codemode experiment branches
- other branches based on the 261-commit-old baseline

Only reproduce an old behavior if a current StreamHub test demonstrates a real missing capability.

### Duplicated protocol translation

Do not add OpenAI/Anthropic compatibility merely because `M365-Copilot2API` contains it.

Where New API already provides reliable protocol translation, keep:

```text
client protocols
      |
      v
   New API
      |
      v
m365-copilot-proxy
      |
      v
M365 Copilot
```

`m365-copilot-proxy` should focus on M365 semantics rather than becoming a general protocol gateway.

### Blind account failover

Never switch M365 identities mid-conversation merely because another profile is available.

Failover is safe by default only before establishing conversation ownership.

### Weak credential encryption defaults

Do not adopt built-in/public fallback encryption keys or similar convenience behavior for persisted refresh credentials.

Credential persistence must use an explicit trusted secret/keychain arrangement.

## Harness/prose-supervisor

Keep `ravikiranp123/prose-supervisor` as a separate evaluation candidate.

It is not a dependency of profiles, scheduling, multi-user authorization, or administration.

Validate and merge it independently if it still improves current StreamHub behavior.

## Implementation order

1. Validate and integrate `profiles-on-main`.
2. Add typed profile health.
3. Add caller/API-key to allowed-profile authorization.
4. Add new-conversation scheduling with sticky conversation ownership.
5. Add typed cooldown/error policy.
6. Add metrics/event collection.
7. Add admin API.
8. Add admin web UI.
9. Benchmark first-token failover.
10. Benchmark StreamHub connection prewarming.
11. Evaluate harness/prose-supervisor separately.
12. Keep PKCE outside the critical path unless a later security-reviewed implementation proves worthwhile.

## Design rule

One maintained M365 protocol implementation: current `cramt` StreamHub.

Everything added locally should solve one of these higher-level concerns:

- identity isolation
- multi-user authorization
- account/profile scheduling
- health/cooldown management
- administration
- observability
- independently proven harness behavior

Do not reintroduce protocol workarounds from old branches unless current upstream behavior demonstrates that the problem still exists.

## Legacy ChatHub regression checks

Before archiving the sibling `../m365-copilot-openai-proxy`, retain it temporarily **only as a behavioral reference for connection/session lifecycle behavior**.

Do not port its ChatHub implementation or generic API translation code. Instead, inspect it for behaviors that may still matter under current `cramt` StreamHub and turn useful discoveries into regression tests against current `m365-copilot-proxy`.

Reference project:

```text
../m365-copilot-openai-proxy
```

### Behaviors to extract and validate

1. **Client cancellation**
   - What happens when the downstream client aborts an in-flight streamed response?
   - Does cancellation propagate to the upstream M365 connection?
   - Does upstream generation stop, or continue consuming resources after the client is gone?
   - Can the same proxy/session be used normally afterward?

2. **Client disconnect**
   - Abrupt TCP/SSE client disconnect during generation.
   - Disconnect before the first token.
   - Disconnect midway through a streamed response.
   - Verify cleanup of listeners, streams, promises, and upstream connections.
   - Verify no orphan generation or stale session remains.

3. **Upstream WebSocket disconnect**
   - Upstream socket closes before generation begins.
   - Upstream socket closes midway through generation.
   - Distinguish clean completion from premature connection loss.
   - Verify the client receives a useful terminal error rather than a hang or false success.

4. **Cancellation/disconnect during tool activity**
   - Client disconnect while a tool request is pending.
   - Disconnect during a tool-result continuation.
   - Ensure cancellation cannot leave a conversation/session permanently busy or corrupt the next turn.

5. **Conversation continuity after failure**
   - After cancellation or a transport disconnect, determine whether the existing conversation remains usable.
   - If StreamHub requires a new connection or conversation after particular failures, make that behavior explicit rather than relying on historical ChatHub recovery logic.

6. **Resource cleanup**
   - Abort handlers are removed after completion.
   - WebSocket/event listeners do not accumulate across turns.
   - Streams/readers are released.
   - Timers are cleared.
   - Failed/disconnected requests do not retain conversation/session objects indefinitely.

### Decision rule

For each behavior, compare:

```text
current cramt StreamHub implementation
vs.
legacy ../m365-copilot-openai-proxy behavior
```

Classify the result as:

- **UPSTREAM SOLVED** — current StreamHub already handles it correctly; port nothing.
- **TEST ONLY** — current behavior is correct but worth protecting with a regression test derived from the legacy case.
- **KEEP/FIX** — current StreamHub demonstrably mishandles the case; implement the smallest current-architecture fix.
- **OBSOLETE** — the ChatHub-specific behavior no longer maps meaningfully to StreamHub.

Do not bring legacy ChatHub recovery code into the current proxy without first reproducing the corresponding failure against current `cramt` StreamHub.

Once these lifecycle cases have been inspected and useful regression cases captured, `../m365-copilot-openai-proxy` can be archived.
