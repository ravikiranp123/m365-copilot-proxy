# Multi-Profile System Review

Date: 2026-12-19  
Scope: `config/profiles.json`, `config/tool-catalog-state.json`, managed gateway/worker runtime, request routing, model discovery, health/admission, MCP tool routing, tool-catalog sync, CSV user pool, admin diagnostics, and live processes.  
Mode: Read-only audit (no code/config mutations, no live M365 turns).

## Verdict

The core multi-profile foundation works (isolated data dirs, non-overlapping ports, durable v2 thread ledger, shared-key gateway auth, wildcard/group consent on all 14 `secadvbot` profiles, 20/20 targeted test files passing), **but it is not cleanly set up right now.** There are **4 P0 issues** actively breaking admission, health, and model policy enforcement on the live gateway, plus **7 P1 issues** across config drift, fallback routing, and MCP callback amplification/leakage.

| Severity | Count | Summary |
|---|---|---|
| **P0** | 4 | Active live bugs: `403 model_not_permitted` permanently poisons profile auth health; `quota_exhausted` leaks `activeRequests`; `ravi` leaks 36 models into gateway `/v1/models`; non-policy 4xx clears cooldowns/failures |
| **P1** | 7 | Profile/tenant drift (`h2564`, `ravi`, `t10011`, `testuser10`); fallback path bypasses durable thread invariants; MCP fan-out probes 14 workers per callback & drops stale owners; `fallbackTools` cross-conversation leak; MCP header mismatch/forwarding; stale `CopilotHarnessDev` `:4241`; gateway/worker start-time skew |
| **P2** | 10 | `tool-prepare` hardcodes `claude-opus-4.8`; `tool-catalog-sync` omits `.env` & burns attempts; partial catalog `d5985919` sync; admin diagnostics uses startup registry snapshot; `ERR_HTTP_HEADERS_SENT` / `AbortError` churn in `gateway.log`; `observeToolPermissions` side effects; single-tool/hardcoded-`isError` MCP resume; hardcoded CSV fallback password; unreachable `OPTIONS` / unauthenticated loopback internal header (intentional tradeoff) |
| **P3** | 6 | Schema/code drift (`models`), stale lock/state files, stale doc claims, `cmdAdd` cross-tenant agent copy, empty-string env blanking |

---

## Live Topology Snapshot

- **Gateway**: `:4141` (`pid 98737`, started `23:08:29`), `routing.mode = "auto"`, `defaultProfile = "ato"`, `M365_PROXY_KEY_FILE` set in `.env`.
- **Dev gateway**: `CopilotHarnessDev` service on `:4241` (`pid 64085`/`64089`, up `7h51m`, started `15:34:04`).
- **Configured profiles**: 15 total (14 running, 1 stopped).
- **Gateway `/v1/models`**: returns **36 models** (expected: 5 approved routes).
- **Gateway `/admin/metrics`**: `requests=37`, `successes=21`, `errors=16` (`auth_denied=15`, `quota_exhausted=1`).
- **Durable thread ledger**: `~/.local/state/m365-copilot-proxy/managed-threads-e9ad46765c90d52cbe9f3f5a.json` (v2, 12 records: 11 `bound`, 1 `unavailable`, 0 `inFlight`).
- **CSV user pool**: `user-pool-2c0b0d0b76b1d61c7c85f271.json` (`/Users/ravi/projects/proxies/users.csv`, 11 provisioned, 0 failed).
- **Targeted unit/integration tests**: `20 passed (20)`, `239 passed (239)` in 5.08s.
- **Build timestamps**: `packages/proxy/.output/server/index.mjs` (`17:19:26Z`), `config/profiles.json` (`17:53:46Z`), `config/tool-catalog-state.json` (`17:56:12Z`).

| Profile | Port | Tenant | Running | Policy | Models | Health (gateway) | Active | Tool perms |
|---|---:|---|---|---|---|---|---:|---|
| `ato` | 4142 | `b0026544` (`secadvbot`) | yes (`14749`, 23:14) | 5 rules / 5 routes | 5 | `ready`, `healthy` | 0 | `group:v14/p0` |
| `h2564` | 4145 | `2bac35e7` (**other!**) | **no** | **NONE** | 0 | `unavailable` | 0 | `NO_FILE` |
| `ravi` | 4149 | `b0026544` (`dev.kb4od.run`) | yes (`14752`, 23:14) | **NONE** | **36** | `ready`, `healthy` | 0 | `wildcard:v14/p0` |
| `t10011` | 4144 | `b0026544` (`secadvbot`) | yes (`14750`, 23:14) | **4 rules / 4 routes** (no `gpt-6-sol`, no `native`) | **4** | `ready`, `unknown` | **1 (leaked)** | `wildcard:v14/p0` |
| `testuser1` | 4148 | `b0026544` (`secadvbot`) | yes (`14751`, 23:14) | 5 rules / 5 routes | 5 | `ready`, `healthy` | 0 | `wildcard:v14/p0` |
| `testuser10` | 4147 | `b0026544` (`secadvbot`) | yes (`98736`, 23:08) | **6 rules / 5 routes** (+chathub opus-4.8) | 5 | `ready`, **`denied` (3 fails)** | 0 | `group:v14/p0` |
| `testuser100` | 4150 | `b0026544` (`secadvbot`) | yes (`14753`, 23:14) | 5 rules / 5 routes | 5 | `ready`, `healthy` | 0 | `wildcard:v14/p0` |
| `testuser1000` | 4151 | `b0026544` (`secadvbot`) | yes (`14754`, 23:14) | 5 rules / 5 routes | 5 | `ready`, `healthy` | 0 | `wildcard:v14/p0` |
| `testuser10000` | 4152 | `b0026544` (`secadvbot`) | yes (`14755`, 23:14) | 5 rules / 5 routes | 5 | `ready`, `healthy` | 0 | `wildcard:v14/p0` |
| `testuser10001` | 4153 | `b0026544` (`secadvbot`) | yes (`14756`, 23:14) | 5 rules / 5 routes | 5 | `ready`, `healthy` | 0 | `wildcard:v14/p0` |
| `testuser10002` | 4154 | `b0026544` (`secadvbot`) | yes (`14757`, 23:14) | 5 rules / 5 routes | 5 | `ready`, `healthy` | 0 | `wildcard:v14/p0` |
| `testuser10003` | 4155 | `b0026544` (`secadvbot`) | yes (`14758`, 23:14) | 5 rules / 5 routes | 5 | `ready`, `unknown` | 0 | `wildcard:v14/p0` |
| `testuser10004` | 4156 | `b0026544` (`secadvbot`) | yes (`14759`, 23:14) | 5 rules / 5 routes | 5 | `ready`, `unknown` | 0 | `wildcard:v14/p0` |
| `testuser10005` | 4157 | `b0026544` (`secadvbot`) | yes (`14760`, 23:14) | 5 rules / 5 routes | 5 | `ready`, `unknown` | 0 | `wildcard:v14/p0` |
| `testuser10006` | 4158 | `b0026544` (`secadvbot`) | yes (`14761`, 23:14) | 5 rules / 5 routes | 5 | `ready`, `unknown` | 0 | `wildcard:v14/p0` |

Note: `budget` is `93–95/100 (reserve=5)` with `rechargeWait=0` across all 14 running workers. `tool-catalog-state.json` contains 3 catalogs; all 14 `secadvbot` profiles have `tool-permissions.json` verified `v14/p0`.

---

## Verified Strengths

- **Data-dir & port isolation**: `validateProfileRegistry` (`packages/proxy-lib/src/profiles.ts:185-275`) and `validateManagedTopology` (`scripts/profiles.ts:479-509`) reject duplicate ports and symlink-overlapping data dirs.
- **Credential/secret stripping**: `buildManagedWorkerEnv` (`packages/proxy-lib/src/worker-env.ts:75-120`) strips `SENSITIVE_ENV_NAME` and `ACCOUNT_PRIVATE_ENV` (keeping `M365_AGENT_ID` and `M365_TRANSPORT`) and forces loopback binding (`HOST=NITRO_HOST=127.0.0.1`, `M365_BACKENDS=chat`).
- **Gateway auth & MCP path validation**: `checkAccess` / `classifyMcpPath` (`packages/proxy-lib/src/access.ts:39-137`) validate canonical `/<key>/mcp` paths, reject header auth on bare `/mcp`, use `timingSafeEqual`, reject disallowed `Origin`, and redact credential paths in `cors.ts`.
- **Durable thread ownership store**: `ManagedThreadOwnershipStore` (`packages/proxy-lib/src/managed-thread-ownership.ts`) is single-writer locked, atomic (`fsync` + rename + dir `fsync`), v2 schema (no caller-keyed v1), and marks in-flight `dispatching` records `unavailable` on crash recovery.
- **Unit/integration suite health**: all 20 targeted multi-profile/MCP test files pass (`239/239` tests).

---

## Findings

### P0 — Active Breakage in Live Routing, Admission, and Policy

#### P0-1. `403 model_not_permitted` permanently poisons profile `authentication = "denied"`
- **Where**: `packages/proxy-lib/src/profile-health.ts:132-145`, `packages/proxy-lib/src/handler.ts:843-846`, `packages/proxy/lib/managed-chat.ts:227-237,521-531`
- **Mechanism**: The doc comment in `profile-health.ts:132-133` states *"safety/model-route refusals are not account-health failures, so they return null"*, yet line 144 unconditionally returns `{ failure: "auth_denied" }` for any HTTP `403`. Workers return HTTP `403` with `code: "model_not_permitted"` when a request violates `modelPolicy`. `noteProfileFailure` sets `health.authentication = "denied"`, which causes `profileEligibility` (`profile-scheduler.ts:43-47`) to exclude the entire profile from `auto` placement indefinitely until a succeeding explicit request resets it.
- **Live evidence**: Gateway `/admin/profiles` shows `testuser10` at `auth=true/denied`, `fail=auth_denied(3)` after 15 `model_not_permitted` rejections on `claude-opus-4.8-streamhub`, `-chathub`, and `-chathub-native-included` (even though `testuser10` is healthy and actively serving requests at `17:56:17Z`).
- **Fix**: Return `null` from `classifyProfileResponse` when `status === 403 && code === "model_not_permitted"` (and similar non-auth 403 policy codes), and always decrement `activeRequests` without altering auth/cooldown state.

#### P0-2. `priority_access_exhausted` (and unclassified `errorCode`/`errorType`) leaks `activeRequests` permanently
- **Where**: `packages/proxy/lib/managed-chat.ts:226-244` (`finishTurn`) and `packages/proxy/lib/managed-chat.ts:525-539` (`handleFallbackManagedGatewayChat`)
- **Mechanism**: `begin()` increments `activeRequests` (`profile-health.ts:56-62`). `activeRequests` is only decremented inside `noteProfileSuccess` or `noteProfileFailure`. Both `finishTurn` and `handleFallbackManagedGatewayChat` skip calling either when `result.errorCode === "priority_access_exhausted"` (or in `finishTurn`, when `result.errorCode || result.errorType` has no matching `failure`). Every such event permanently consumes 1 of `capacity = 2` admission slots (`server-profile-state.ts:29`) until gateway restart.
- **Live evidence**: Gateway `/admin/profiles` shows `t10011` stuck at `active=1`, `reqs=1`, `fail=null(0)` matching the single `t10011 claude-opus-5.5 -> quota_exhausted` event in `/admin/events`.
- **Fix**: Add a dedicated `release(profile)` / `finishNeutral(profile)` method on `ProfileHealthStore` (or pass `decrementActive` in `finally` paths) and invoke it for every terminal branch that neither calls `succeed()` nor `fail()`.

#### P0-3. `ravi` has no `modelPolicy`, exposing all 36 unapproved/credit/legacy models on gateway `/v1/models`
- **Where**: `config/profiles.json` (`profiles.ravi.modelPolicy` absent), `packages/proxy/lib/managed-models.ts:44-52`
- **Mechanism**: `discoverManagedModels` parses `profile.modelPolicy` per worker; when absent it falls back to `DEFAULT_POLICY` (`allowCredits: false, allowMetered: true, rules: [], routes: {}`), admitting every non-credit catalog entry from `ravi`. Because `models` is the union across all ready workers, `ravi` injects 31 extra model IDs (`gpt-5.2/5.3/5.4`, `gpt-5.6*`, `gpt-6.1-sol`, `gpt-6.2-sol`, `auto`, `quick`, `claude-*`, etc.) that 13 of 14 running workers deny.
- **Live evidence**: `GET http://127.0.0.1:4141/v1/models` currently returns **36 models** instead of 5.
- **Fix**: Apply the approved 5-route/5-rule `modelPolicy` (and `observe`) to `ravi`, and optionally fail closed in `discoverManagedModels` if a profile lacks `modelPolicy` in a managed policy-enforced gateway.

#### P0-4. Non-policy 4xx responses falsely call `profileHealth.succeed(profile)`
- **Where**: `packages/proxy/lib/managed-chat.ts:238-242` (`finishTurn`) and `packages/proxy/lib/managed-chat.ts:532-535` (`handleFallbackManagedGatewayChat`)
- **Mechanism**: In `finishTurn`, `else if (response.status < 500)` runs when `failure === null` (e.g. HTTP 400/404/409/422) and calls `profileHealth.succeed(profile)`. In `handleFallbackManagedGatewayChat`, the bare `else` does the same. `noteProfileSuccess` unconditionally sets `authentication: "healthy"`, `consecutiveFailures: 0`, and clears `cooldownUntil` and `retryAfterMs`.
- **Impact**: A single malformed client 400 can clear an active rate-limit cooldown or flip an `expired`/`denied` profile back to `healthy`.
- **Fix**: Only call `profileHealth.succeed(profile)` on `response.ok && !result.errorCode && !result.errorType`; use the neutral `activeRequests` decrement (from P0-2) for client 4xx.

---

### P1 — Configuration Drift, Fallback Divergence, and MCP Tool Routing

#### P1-1. `config/profiles.json` drift across profiles and tenants
- **Evidence**:
  - `h2564` (port `4145`, stopped): belongs to a **different tenant** (`2bac35e7-8e5c-4526-8981-89206bc4d891`) than `ato`/all 13 other profiles (`b0026544-7602-401d-b6ff-a3a12cfb80ca`), has `modelPolicy: null`, `observe: null`, **yet carries `secadvbot`'s `M365_NATIVE_MCP_AGENT_ID`** (`T_eaf7f8e8-e5a1-d046-5581-b06c4a59ff5e.copilotHarnessAgent`). Starting it will both pollute `/v1/models` and break native MCP callbacks.
  - `ravi` (port `4149`, running): `modelPolicy: null`, `observe: null`, sets `env.M365_TRANSPORT = "streamhub"` explicitly.
  - `t10011` (port `4144`, running): `modelPolicy` has **4 rules / 4 routes** — missing `gpt-6-sol` and missing `"agent": "native"` on all 4 Claude rules/routes.
  - `testuser10` (port `4147`, running): `modelPolicy` has **6 rules / 5 routes** (extra allow rule for `claude-opus-4.8` on `chathub`/`included`/`native`).
- **Fix**: Reconcile `ravi`, `t10011`, and `testuser10` to the intended policy (confirming whether `testuser10`'s extra `chathub` rule is deliberate). Either give `h2564` its own tenant agent ID + `modelPolicy`, disable it, or remove it from the active `secadvbot` pool registry.

#### P1-2. Ordinary fallback chat path bypasses durable ownership and breaks MCP stickiness
- **Where**: `packages/proxy/lib/managed-chat.ts:361-547` (`handleFallbackManagedGatewayChat`), triggered for all requests lacking `X-M365-Thread-ID` (`managed-chat.ts:575-583`).
- **Live evidence**: `gateway.log` shows live traffic arriving at `http://host.docker.internal:4141/v1/chat/completions` (New API / OMP path without `X-M365-Thread-ID`).
- **Issues**:
  1. `fallbackConversations` is in-memory only — lost on every gateway restart.
  2. `lookupFallbackProfile` (`managed-chat.ts:378`) matches only `body.messages.length > b.sentMessageCount` — **no `replyKey` match and no in-flight guard**. Concurrent conversations sharing an opener + tool list can collide or steal each other's binding.
  3. `bindFallbackProfile` (`managed-chat.ts:491`) mutates the binding immediately when `upstream.ok` is returned, before the SSE stream completes.
  4. Under `autoBare && existing`, if readiness returns `stale`, `unavailable`, or `recharge.waitMs > 0` (`managed-chat.ts:431-452`), it **switches workers mid-conversation without checking `canHandoff`**. On a native-MCP turn with a parked `tools/call`, switching workers orphans the parked call on the original worker's `mcpBridge`.
  5. Explicit profile prefix conflicts silently override `existing.profile` (`managed-chat.ts:424-427`) instead of returning `409`.
- **Fix**: Decide whether New API/OMP should pass a stable `X-M365-Thread-ID` (or derive one cleanly at the gateway), or harden fallback with `replyKey` + in-flight tracking, post-stream binding, and refusal to switch workers mid-tool-loop.

#### P1-3. MCP gateway fallback fans out `server/discover` to all 14 ready workers and fails 404 on stale readiness
- **Where**: `packages/proxy/routes/mcp.post.ts:34-72`
- **Mechanism**: Because ordinary OMP/New API requests have no `managedThreadOwnership` record, `lookupConversation(conversationId)` returns `null`. The gateway then calls `/_internal/readiness` on all 14 configured matching workers, filters to `status === "ready" && !state.stale`, and sends a synthetic `POST server/discover` to **every** ready worker (14 parallel loopback calls) on every single MCP callback (`server/discover`, `tools/list`, `tools/call`).
- **Live evidence**: `t10011/debug.log` and `testuser10/debug.log` show repeated `MCP server/discover cid=891a39a3-...` probe traffic hitting non-owning workers.
- **Risks**:
  - If the owning worker's 1s `/_internal/readiness` check times out or returns `stale: true` under load, it is dropped from `readyCandidates` and the real MCP callback fails `404 Unknown or ambiguous MCP conversation`.
  - O(N) probe amplification per callback as CSV pool grows toward `maxWorkers = 25`.
  - `server/discover` checks `mcpBridge.ownsConversation(cid)` which only knows `toolsByConversation.has(cid)`.
- **Fix**: Cache a short-lived `conversationId -> profile` map on the gateway when fallback/worker responses identify the owning conversation (e.g., via an internal `X-M365-Conversation-ID` response header or recording fallback conversations in the gateway's lookup map), falling back to probes only on cache miss.

#### P1-4. `McpToolBridge.fallbackTools` leaks tool catalogs across conversations
- **Where**: `packages/proxy-lib/src/mcp-bridge.ts:348-365`, `packages/proxy/routes/_internal/tool-prepare.post.ts:174`
- **Mechanism**: `registerTools()` overwrites a single process-wide `this.fallbackTools`. `getToolsForConversation(cid)` returns `this.fallbackTools` whenever `cid` is missing or unknown. `releasePreparationConversation(cid)` deletes `toolsByConversation.delete(cid)` **without** clearing `this.fallbackTools`.
- **Impact**: Any `tools/list` for an unknown/evicted/mismatched conversation silently receives the last registered tool catalog (potentially from a disposable `tool-prepare` run or a different client harness).
- **Fix**: Return `[]` (or fail cleanly) for unknown `conversationId` when running in multi-conversation/managed worker mode, or pass an explicit preparation-scoped flag and avoid writing preparation catalogs to `fallbackTools`.

#### P1-5. MCP header handling mismatch and unsafe forwarded headers in `routes/mcp.post.ts`
- **Where**: `packages/proxy/routes/mcp.post.ts:35,86-96` vs `packages/proxy-lib/src/mcp-bridge.ts:595-597` and `packages/proxy/middleware/managed-worker.ts:19-28`
- **Issues**:
  1. `mcp.post.ts:35` requires `x-microsoft-ai-conversationid` (returns `400` if absent), while `mcp-bridge.ts:595-597` also accepts `conversation-id` and `x-conversation-id`.
  2. On the real forward (`mcp.post.ts:86-96`), `origin` is NOT stripped. If an allowed `Origin` passes `cors.ts` on the gateway, `workerMcpAccess` rejects it with `403 private_mcp_required` on the worker.
  3. Unlike the synthetic `server/discover` probe (lines 62-64), the real forward keeps incoming `host`, `content-length`, `transfer-encoding`, and `content-encoding` headers unchanged when proxying to `127.0.0.1:<port>`.
- **Fix**: Normalize conversation ID headers consistently, strip `origin` and `host` (and hop-by-hop headers) on the internal worker forward.

#### P1-6. `CopilotHarnessDev` service on `:4241` is still running with stale `T_356...` agent binding
- **Evidence**: `o2ctl services list` shows `CopilotHarnessDev` ready (`pid 64085`/`64089`, up `7h51m`). `.probe-runtime/copilot-harness-rollout/dev-state/profiles.json` binds `ato` on `:4142` to `T_35638a51-f9cf-d038-8230-2a9bdce00aeb.copilotHarnessAgent` (stale, superseded by `T_eaf7f8e8-e5a1-d046-5581-b06c4a59ff5e.copilotHarnessAgent`).
- **Risk**: Shares worker port `:4142` (`ato`) with the live production gateway while pointing at a non-existent/stale agent ID.
- **Fix**: Stop `CopilotHarnessDev` or update its profile to the actual dev app agent ID and isolated worker port.

#### P1-7. Live process start-time skew vs `config/profiles.json`
- **Evidence**:
  - `gateway` (`98737`) and `testuser10` (`98736`) started `23:08:29`.
  - The other 13 workers (`14749–14761`) started `23:14:25`.
  - `config/profiles.json` mtime is `17:53:46Z` (after `23:14:25` IST = `17:44:25Z`!).
- **Impact**: Running workers and gateway may have stale env/policies relative to `config/profiles.json` (and `testuser10` shows `auth_denied` from earlier requests).
- **Fix**: After reconciling `config/profiles.json`, do one coordinated `pnpm profiles stop all && pnpm profiles start all` (and verify `/admin/profiles` matches disk).

---

### P2 — Tool-Catalog Sync, Admin Diagnostics, Error Handling, and Edge Cases

1. **`tool-prepare.post.ts:119,134` hardcodes `"claude-opus-4.8"`**: ignores the worker's `modelPolicy`. Any worker whose policy denies `claude-opus-4.8` will fail tool preparation with HTTP 403.
2. **`tool-catalog-sync.ts:107` `defaultStart` omits `.env`**: passes `managedBaseEnvFrom({}, process.env, false)` instead of loading `.env`, so auto-started workers miss `M365_DEBUG`, `M365_AVOID_THROTTLING`, `M365_BUDGET_RESERVE`, `M365_BUDGET_MAX_WAIT_MIN`, and `M365_ACCEPT_LEGACY_FENCES`.
3. **`tool-catalog-sync.ts:206-214,249` retry/preemption defects**: foreground preemption during boot throws `did not become ready`, records a failure, and burns 1 of 3 max attempts. Line 249 only checks `this.state.profiles` entries for pending retries, ignoring newly added profiles until another watcher event.
4. **Partial catalog sync in `config/tool-catalog-state.json`**: 3 catalogs exist; catalog `d5985919...` (14 tools) is verified only on `ato`, `t10011`, and `testuser10` — missing from the other 11 `secadvbot` profiles. (Note: `tool-permissions.json` already reports `v14/p0` wildcard/group on all 14.)
5. **`managed-admin-diagnostics.ts:7` uses startup snapshot**: reads `runtime.registry.profiles[profile]` rather than `loadProfileRegistry()`. Profiles added dynamically by `ManagedUserPoolProvisioner` appear in `/admin/profiles` (via `AdminService`), but stay `readiness: "unknown"` until gateway restart.
6. **Unhandled abort/header errors in `gateway.log`**: 1,249 `[request error] [unhandled] [POST] http://host.docker.internal:4141/v1/chat/completions` and 176 `ERR_HTTP_HEADERS_SENT` entries (`completions.post.ts` `abortIfDisconnected` aborting after response headers are already flushed). Also 22 errors for `https://wealth-tensor.ravimakes.com/mcp` (external host noise/legacy tunnel).
7. **`mcp-bridge.ts:624` triggers `observeToolPermissions` unconditionally on worker `tools/list`**: including synthetic/local calls if `x-m365-local-discovery` isn't set, and `PermissionQueue.grants` (`tool-permissions.ts:39`) is in-memory only — every worker restart re-runs Playwright Settings UI consent reconciliation on the first `tools/list` (slow/fragile; intentional per comment, but worth factoring into startup/timeout budgets).
8. **Native MCP tool resumption limitations (`handler.ts:957-960`)**: only checks `last` message for `tool_call_id` (misses parallel tool calls) and hardcodes `isError = false` in `resolveToolResult`.
9. **CSV user pool password fallback (`managed-user-pool.ts:62`)**: `sharedPassword ||= "defaultPass1"`. The recorded `user-pool-2c0b0d0b76b1d61c7c85f271.json` CSV headers contain no `password` or `mfa_secret` column, meaning provisioning relies on env/file or that hardcoded fallback.
10. **Unreachable `OPTIONS` / loopback trust model**: `routes/mcp.post.ts:29` `OPTIONS` return is unreachable behind `cors.ts`. `managed-worker.ts:19-30` accepts any loopback caller presenting `x-m365-internal-profile: <name>` with no internal shared secret (documented local-operator tradeoff in `docs/multi-profile-admin-plan.md`).

---

### P3 — Documentation, Schema, and Workspace Hygiene

1. **`config/profiles.schema.json` omits `models`**: `profiles.ts:238-242` still parses `models` as deprecated metadata; schema validation (`additionalProperties: false`) rejects it.
2. **Stale state/lock artifacts** in `~/.local/state/m365-copilot-proxy/`: `managed-threads-e9ad46765c90d52cbe9f3f5a.json.lock.stale.65011.1797653295`, `managed-threads-e9ad46765c90d52cbe9f3f5a.json.lock.stale.lcASIuZu/`, and 7 older registry-hash `managed-threads-*.json` files.
3. **Doc drift in `docs/multi-profile-admin-plan.md`**: states `X-M365-Thread-ID` is required on every managed chat turn, contradicting `handleFallbackManagedGatewayChat` serving live New API/OMP traffic without it.
4. **`scripts/profiles.ts:433` `cmdAdd` copies default profile's `M365_NATIVE_MCP_AGENT_ID` unconditionally**: doesn't check whether the new account is in the same tenant (likely how `h2564` got `secadvbot`'s agent ID).
5. **`worker-env.ts:82-92`**: blanks sensitive/private env keys to `""` instead of `delete`ing them.
6. **Pre-existing dirty working tree**: `README.md`, `docs/hypotheses.md`, and untracked `scripts/tool-registry-clobber-probe.mjs` were untouched during this audit.

---

## Recommended Fix Order

1. **Immediate gateway correctness (P0)**: fix `classifyProfileResponse` for `403 model_not_permitted` (P0-1), add neutral `activeRequests` release for `quota_exhausted` / unclassified error codes (P0-2), and restrict `profileHealth.succeed()` to `response.ok && !errorCode && !errorType` (P0-4).
2. **Immediate config & runtime alignment (P0-3, P1-1, P1-6, P1-7)**: apply approved `modelPolicy` to `ravi`, reconcile `t10011` and `testuser10`, isolate/disable `h2564` (wrong tenant), stop or fix `CopilotHarnessDev` `:4241`, restart gateway + workers cleanly.
3. **MCP & fallback routing hardening (P1-2..P1-5)**: remove `fallbackTools` cross-conversation leak, strip `origin`/`host`/framing headers on real MCP forwards, add `conversationId -> profile` caching to eliminate 14× `server/discover` fan-out, and harden fallback conversation matching/tool-call stickiness (or require stable `X-M365-Thread-ID` from New API/OMP).
4. **Operational reliability (P2/P3)**: fix `tool-catalog-sync` `.env` loading and retry accounting, parameterize `tool-prepare` model from worker policy, reload registry in `managed-admin-diagnostics`, clean up stale lock/state files, and fix `ERR_HTTP_HEADERS_SENT` abort handling.
