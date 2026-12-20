# Multi-profile routing redesign: one thread identity, end to end

> **Superseded by `multi-profile-reliability-plan.md`.** Kept only as history. These parts conflict with that plan and must NOT be implemented: Step 2 (choosing a thread by transcript digest; use harness session IDs instead, measured in F71.18/F71.19), Step 3.2 (automatic handoff after 60 s outage), Step 4.3 (sending the callback to the single ready worker as a guess), Step 5.2–5.3 (turning a timed-out or late tool result into a user turn). Step 6 already landed in `0d8a293`.

Status: plan (not implemented). Audience: an implementer with no prior context.
Operating rules from AGENTS.md still apply: live probes sequential, `M365_AVOID_THROTTLING=1 M365_DEBUG=1`, stop on `TurnBudgetHold`/`PerUserThrottled`, log outcomes in `docs/hypotheses.md`.

## 1. Diagnosis

### 1.1 Four ownership stores, four different keys

| Store | Key | Durable | Used by |
|---|---|---|---|
| `ManagedThreadOwnershipStore` (`packages/proxy-lib/src/managed-thread-ownership.ts`) | `X-M365-Thread-ID` | yes (fsync ledger) | only clients sending the header — **not** OMP/Pi/OpenCode via New API |
| `fallbackConversations` (`packages/proxy/lib/managed-chat.ts`) | fingerprint(opener+tools) + `lastReply` heuristic + toolCallIds | **no** | all real traffic |
| `mcp-owner-cache.ts` | M365 conversation id → profile | **no** | gateway `/mcp` |
| worker `McpToolBridge` (`toolsByConversation`, `parkedCalls`, `fallbackTools`) | M365 conversation id / call id | **no** | worker `/mcp` |

The strongest store serves no real traffic; real traffic runs on the weakest (heuristic, in-memory). Every symptom maps to a gap between these stores.

### 1.2 Symptom → mechanism

| Symptom | Mechanism (code) |
|---|---|
| Stops after a few turns | (a) Historical only: before 0d8a293 (2026-12-19T19:19Z) the parked `tools/call` timeout was 120 s, and logs show timeouts for `bash`, `ask`, `wait`, `eval`, `write` (last: testuser10 2026-12-19T17:36Z). The default is now 60 min (`nativeMcpTimeoutMs`, `packages/proxy-lib/src/mcp-bridge.ts:119`); no post-change 120 s timeouts exist. A timed-out call (now >60 min) still leaves the late client result orphaned. (b) `lookupFallbackProfile` misses (reply text normalization differs, or the binding still has `activeRequests>0` while the previous SSE tail drains) → turn placed as a new thread → new upstream conversation, possibly another worker → context loss. (c) `autoBare && existing` path re-places the thread on another profile when readiness is `stale`/recharging, with no `canHandoff` check. |
| Stops when running multiple threads | Concurrent OMP threads share the same system prompt + tool list ⇒ same fingerprint bucket. Fallback rule `bucket.length === 1 ? candidates[0]` no longer applies, so only an exact `lastReply` match binds; any mismatch = new thread. Capacity 2 per profile + `activeRequests` exclusion amplifies this. |
| Sometimes just stops (fresh) | Gateway `/mcp` with no owner: readiness probe (1 s) of every profile sharing the agent id, then `server/discover` fan-out. Every idle worker logs ~270–540 `server/discover` hits; a slow/stale owner is dropped ⇒ `404 Unknown or ambiguous MCP conversation`. Gateway restart wipes `fallbackConversations` and owner cache ⇒ tool resumes return `409 managed_thread_conflict`. `fallbackTools` can hand an unknown conversation another conversation's catalog. |

Not fixable here (upstream, see memory/F71.x): StreamHub turn-1 tool loss; Sonnet 5.5 sporadic `InternalError` empty continuation (284–685 `InternalError` lines per busy worker). Plan below makes those fail **loudly and recoverably** instead of silently.

Gap: the gateway log location was not found on disk (service output); the plan adds a persistent gateway log.

### 1.3 External prior art

MCP Streamable HTTP deployments solve multi-instance routing by **deterministic session-id → instance affinity from a shared store**, not by probing instances ([MCP spec: Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http), [Microsoft distributed session affinity](https://github.com/microsoft/mcp/blob/main/core/Microsoft.ModelContextProtocol.HttpServer.Distributed/README.md), [AWS AgentCore session stickiness](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-mcp-protocol-contract.html), [agentgateway stateful MCP](https://agentgateway.dev/docs/kubernetes/latest/documentation/mcp/session)). Same rule applies to chat: the gateway mints the identity, persists it, and routes by lookup.

## 2. Target architecture

```mermaid
flowchart LR
  C[OMP/Pi via New API] -->|chat| G[Gateway]
  G -->|resolveThread| L[(ThreadLedger v3<br/>threadId → profile, upstream cid,<br/>prefix digests, tool call ids)]
  G -->|forward + X-M365-Thread-ID| W[Worker profile]
  W -->|x-m365-conversation-id header| G
  M[M365 Copilot] -->|/mcp cid| G
  G -->|lookup cid| L
  G -->|forward| W
```

Invariants (each gets a test):

- **I1** Every chat request resolves to exactly one `threadId` before dispatch; the ledger is the only ownership source.
- **I2** A thread's profile never changes while it has a pending tool call or a non-handoff-safe transcript.
- **I3** At most one in-flight upstream turn per thread; others wait (bounded) — never re-placed.
- **I4** Gateway `/mcp` routes by ledger lookup of the M365 conversation id; no fan-out.
- **I5** Worker never serves a tool catalog for an unknown conversation.
- **I6** A tool result for a timed-out call continues the thread (late-result injection), never 409.
- **I7** Gateway restart loses nothing (all state in the ledger).

## 3. Implementation plan

Each step: files, change, acceptance. Do steps in order; each is independently shippable. Run only the named tests after each step.

### Step 1 — Ledger v3 with secondary indexes

File: `packages/proxy-lib/src/managed-thread-ownership.ts`.

1. Bump `FORMAT_VERSION` to 3. Migrate v2 on load (records unchanged, new fields empty).
2. Add to `ManagedThreadRecord`:
   - `origin: "header" | "derived"`
   - `prefixDigests: string[]` — digest after each completed turn, cap 64 (drop oldest).
   - `toolCallIds: string[]` — ids emitted by this thread, cap 256.
   - `pendingToolCallIds: string[]` — emitted but not yet answered.
   - `lateToolCallIds: string[]` — parked calls that timed out on the worker.
   - `lastActivityAt: number`.
3. Maintain in-memory indexes rebuilt on load: `byPrefixDigest: Map<string, threadId[]>`, `byToolCallId: Map<string, threadId>`, `byConversationId: Map<string, threadId>` (from `upstream.conversationId`).
4. New methods (all write-through with existing atomic persist):
   - `findByPrefixDigest(d): ManagedThreadRecord[]`
   - `findByToolCallId(id)`, `lookupConversation(cid)` (already exists — switch to index)
   - `recordToolCalls(threadId, ids)` — call **before** bytes are forwarded to the client
   - `answerToolCalls(threadId, ids)`, `markToolCallsLate(threadId, ids)`
   - `completeTurn(threadId, digest, transcript)`
   - `bindConversation(threadId, cid)`
5. GC: delete `closed` and records idle > 7 days on load.
6. Write coalescing: persist at most every 50 ms per change burst (single timer); `recordToolCalls` and `bindConversation` persist synchronously (they guard callbacks).

Acceptance: new unit tests in `managed-thread-ownership.test.ts`: v2→v3 migration; index rebuild after reload; `findByToolCallId` after restart.

### Step 2 — Deterministic thread resolution (replaces `fallbackConversations`)

New file `packages/proxy/lib/thread-resolver.ts`; delete `fallbackConversations`, `lookupFallbackProfile`, `acquireFallbackBinding`, `releaseFallbackBinding`, `fallbackFingerprint`, `fallbackReplyKey` from `managed-chat.ts`.

Canonical message form (`canonicalMessage(m)`): `{role, text, toolCallIds, toolCallId}` where `text` = concatenated text parts, whitespace-collapsed, trimmed, reasoning/thinking parts dropped; assistant `tool_calls` reduced to sorted ids. Digest = sha256 over JSON lines of canonical messages.

`resolveThread(body, headers)` order:

1. `X-M365-Thread-ID` present → existing path (`origin: header`).
2. Trailing `role:tool` messages → `byToolCallId` for every id; all must map to one thread else 409 (unchanged rule, now durable).
3. Otherwise find `k` = index of last assistant message. Digest `messages[0..k]` → `findByPrefixDigest`.
   - 0 matches and `k === -1` → new thread.
   - 0 matches and `k >= 0` → new thread with `replay=true` (client resumed a conversation we don't know, e.g. after ledger GC).
   - 1 match → that thread.
   - >1 matches (forked transcript) → prefer the one whose latest digest equals this prefix and is idle; else fork: new thread, `replay=true`.
4. `threadId` for derived threads: `drv_` + uuid.

Side-channel requests (`isEphemeralSideChannel`) keep bypassing resolution.

Acceptance tests (`thread-resolver.test.ts`):
- 5 interleaved conversations with identical system prompt and tools each resolve to their own thread across 4 turns.
- Client reformatting (trailing whitespace, dropped reasoning) still matches.
- Fork produces a new thread.
- Resolution survives a ledger reload (restart).

### Step 3 — Per-thread turn lock, no mid-thread migration

File: `packages/proxy/lib/managed-chat.ts` (merge fallback handler into the managed path so one code path exists).

1. Per-thread async mutex (`Map<threadId, Promise>`). Second request for the same thread waits up to 30 s for the previous turn's **stream to finish**, then proceeds; timeout ⇒ `409 turn_in_flight`.
2. Delete the `autoBare && existing` re-placement block. Owner not ready:
   - pending/late tool calls or `!canHandoff` ⇒ wait for readiness up to 20 s (poll `managedWorkerReadiness.refresh` every 1 s), then `503 owner_profile_unavailable` with `Retry-After`.
   - otherwise and owner unhealthy > 60 s ⇒ explicit handoff: new placement, `replay=true`, ledger `profile` updated in one transaction, event `thread_handoff` logged.
3. Recharge wait on owner ⇒ return existing `rechargeWait` response; never migrate for recharge.
4. Bind digest only after stream completes successfully (`completeTurn`), but tool-call ids at first sight (Step 1 `recordToolCalls` inside `trackFallbackToolCalls`, renamed `trackToolCalls`).
5. Worker forward always sets `X-M365-Thread-ID: <threadId>` and `X-M365-Replay: 1` when `replay=true`. Worker `SessionPool` keys sessions by thread id (verify current key in `packages/proxy-lib/src/handler.ts`; if it keys by transcript checkpoint, add thread id as primary key).

Acceptance (`managed-gateway.integration.test.ts`):
- Owner readiness flaps to stale during a tool loop ⇒ request waits and returns to the same profile.
- Two concurrent requests for one thread serialize; two different threads run in parallel on different profiles when capacity is 1.

### Step 4 — Conversation binding before callbacks; MCP routing by lookup

Files: `packages/proxy-lib/src/handler.ts`, `packages/proxy/routes/mcp.post.ts`, delete `packages/proxy/lib/mcp-owner-cache.ts`.

1. Worker: emit `x-m365-conversation-id` response header as soon as the upstream conversation id is known (confirm it is set before body streaming; it is read in `managed-chat.ts`). Gateway calls `ledger.bindConversation(threadId, cid)` synchronously on headers.
2. Gateway registers a `pendingBindings: Map<threadId, Deferred>` when it dispatches a new turn.
3. `/mcp` on gateway:
   - `ledger.lookupConversation(cid)` → route.
   - Miss and any `pendingBindings` exist ⇒ await them (max 3 s), retry lookup.
   - Still miss ⇒ only if exactly one ready profile has this agent id, route there; else 404. **Remove `server/discover` fan-out.**
4. Drop `x-m365-mcp-owner` header and `ownsConversation` probe usage.

Acceptance (`mcp-gateway.test.ts`): callback arriving 200 ms before header binding routes correctly; with 14 profiles no worker receives a discover probe; restart gateway between turn and callback still routes.

### Step 5 — Bridge hygiene and late tool results

File: `packages/proxy-lib/src/mcp-bridge.ts`.

1. Delete `fallbackTools`; `getToolsForConversation(unknown)` returns `[]` and logs `warn mcp_unknown_conversation`. Remove `allowFallback` option.
2. Timeout: default `M365_NATIVE_MCP_TIMEOUT_MS` is already 60 min (0d8a293); keep it. On timeout respond to M365 with an MCP result `isError:false`, text `"Tool <name> is still running; its result will arrive in the next message."`, and call a new hook `onLateCall(cid, callId)` that the worker forwards to the gateway via the completion stream (SSE comment `: m365-late-call <id>`), so the gateway marks it late in the ledger.
3. Late result path (gateway, `managed-chat.ts`): trailing tool results whose ids are in `lateToolCallIds` ⇒ do not 409; forward as a normal user turn on the owner, with the worker converting each late result into a user-context message `"[Result of earlier <tool> call <id>]\n<content>"`. Remove ids from `late`/`pending`.
4. `resolveToolResult`: handle all trailing tool messages (parallel calls), not only `last`; pass real `isError` when the client marks one.
5. Keepalive and the 60 min default (0d8a293) stay. Verify live that M365 actually holds a parked call past its own client timeout with keepalives (sequential `sleep 200` bash tool, n≥3) and record it in `docs/hypotheses.md`.

Acceptance (`mcp-bridge.test.ts`, `native-tool-affinity.test.ts`): unknown cid gets `[]`; timed-out call then late result produces a continued turn, not 409; two parallel tool results both resolve.

### Step 6 — Health accounting correctness

Files: `packages/proxy-lib/src/profile-health.ts`, `managed-chat.ts` (`finishTurn`).

1. `classifyProfileResponse`: 403 with `model_not_permitted` (and any policy code) ⇒ `null`.
2. Single `settle(profile, outcome)` function used by every terminal branch: `success` only when `ok && !errorCode && !errorType`; `neutral` (release only) for client 4xx, quota, unclassified codes; `failure` otherwise. Assert in tests that `activeRequests` returns to 0 for every branch (table-driven).

### Step 7 — Observability

1. Every log line in gateway, worker, bridge includes `thread=<threadId> cid=<cid> profile=<p>`.
2. Gateway writes `~/.config/opencode-m365/gateway.log` (rotating 20 MB × 5).
3. `GET /admin/threads` (auth as other admin routes): id, origin, profile, state, pending/late call ids, last activity.
4. Events: `thread_created`, `thread_resolved{method: header|toolcall|prefix|fork}`, `thread_handoff`, `mcp_route{method: ledger|pending|single}`, `tool_call_late`.

### Step 8 — Config/ops cleanup (from `docs/multi-profile-review.md`)

Apply `modelPolicy` to `ravi`; reconcile `t10011`/`testuser10`; remove or re-tenant `h2564` (wrong tenant + shared agent id); stop stale `CopilotHarnessDev` :4241; `scripts/profiles.ts cmdAdd` must not copy `M365_NATIVE_MCP_AGENT_ID` across tenants. Coordinated restart after.

## 4. Verification matrix (after all steps)

Automated: run `thread-resolver.test.ts`, `managed-thread-ownership.test.ts`, `managed-gateway.integration.test.ts`, `mcp-gateway.test.ts`, `mcp-bridge.test.ts`, `native-tool-affinity.test.ts`, `profile-health.test.ts`, then `pnpm -r build`.

Live (sequential, throttle-safe, Opus 4.8 included, OMP through New API :8321):

| Case | Pass criterion |
|---|---|
| 1 thread, 10 turns with read/bash | every turn has real tool events; one `threadId` |
| 3 OMP threads in parallel, same repo, 5 turns each | 3 distinct threadIds, no `thread_resolved{fork}`, no 409/404 |
| Restart gateway between turns 3 and 4 | turn 4 resolves via `prefix`; tool resume after restart via `toolcall` |
| `bash sleep 200` tool | completes within the 60 min park; no late-call path |
| Stop owner worker mid-idle (no pending calls) | `thread_handoff` with replay; conversation continues |
| `/mcp` callbacks | zero `server/discover` on non-owner workers |

Record n and outcomes in `docs/hypotheses.md`.

## 5. Risks

- Prefix matching depends on canonicalization matching what New API/OMP echo back. Mitigation: log digest misses with the first differing canonical message (hash only, no content) during rollout.
- Late-result injection changes model-visible transcript; accept, it replaces a hard failure.
- Replay handoff costs a premium turn on paid routes; only triggered after 60 s owner outage.
