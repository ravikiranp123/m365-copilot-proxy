# Rebuild plan: MCP layer on the official TypeScript SDK v2

Status: phases 1–3 implemented 2026-12-20; the SDK handler is the only `/mcp` path and
the switches in §2 are deleted. Scope is the MCP wire layer only.
Ownership/routing stays as specified in `multi-profile-reliability-plan.md`. Tool
catalogs stay per conversation and per harness: no shared or mapped catalog.

## 1. Evidence (2026-12-20, testuser10001, Opus 4.8 included, chathub, native agent)

| Experiment | n | Result | Conclusion |
|---|---|---|---|
| `tools/list` per conversation | all probes | Server returned exactly that conversation's catalog | Per-CID catalog is correct |
| Cache hints `ttlMs:0, cacheScope:private`, ABBA | 8 turns/arm | 5/8 vs 3/8; reversed 2/4 vs 2/4 | No measurable effect in the *mixed-harness* probe. Kept anyway: the SDK sends them by default and single-harness use has looked consistent with them |
| Soft rejection (`isError:false`, descriptive framing, allowlist every turn), ABBA | 8 turns/arm | 3/8 vs 5/8; model reported "NO CONTENT AVAILABLE" for unread files | Rejected: a non-error rejection reads as a real empty result. Keep `isError:true` |
| Mixed harnesses | — | Failures appear when OMP and Hermes are used on the same agent at the same time (Microsoft's tool search is per agent) | Accepted limitation: use one harness at a time |
| SEP-2243 headers from Microsoft | 1 turn | discover/list: `MCP-Protocol-Version`+`Mcp-Method`; call: also `Mcp-Name`; no `Mcp-Param-*`; one discover lacked `MCP-Protocol-Version` | SDK v2 header gate should accept real calls; identify the version-less discover first |

## 2. Decision

Replace the hand-rolled MCP handling in `packages/proxy-lib/src/mcp-bridge.ts`
(`handleRequest`: discover, initialize, list, call, SSE framing, session header) with
`createMcpHandler` from `@modelcontextprotocol/server`. Our code keeps only:

- per-conversation catalog lookup (`x-microsoft-ai-conversationid` → registered tools),
- parking a `tools/call` until the harness posts its `role:tool` result,
- the wrong-harness hard rejection (`isError:true`, current wording),
- ownership and settlement rules from the reliability plan.

The opt-in switches `M365_ALLOWLIST_FRAMING`, `M365_ALLOWLIST_MISMATCH_ISERROR` and
`M365_ALLOWLIST_EVERY_TURN` are deleted after the SDK cutover (falsified or unused).
`M365_NATIVE_MCP_CACHE_TTL_MS` is deleted because the SDK always emits the hints.

## 3. What SDK v2 provides

From its 2026-07-28 support guide:

- `createMcpHandler(factory)`: web-standard `fetch`; serves 2026-07-28 per request and
  the 2025 era statelessly (`legacy: 'stateless'`) from one endpoint. Mount in Nitro
  through the fetch handler or `toNodeHandler` (`@modelcontextprotocol/node`).
- Per-request factory: build an `McpServer` registering that conversation's catalog;
  dynamic catalogs need no global state.
- Cache hints on discover/list by default (`ttlMs:0`, `cacheScope:'private'`).
- No `Mcp-Session-Id` (we currently mint one, which is wrong for 2026-07-28).
- Cancellation: client closes the request's SSE stream. Must abort the parked call and
  fail the turn explicitly.
- SEP-2243 validation of `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` on modern
  request POSTs (400 / -32020 on mismatch).
- Not used: `inputRequired`/`requestState` (Microsoft sends `caps=[none]`).

## 4. Acceptance gate before cutover

Offline, replaying sanitized real request shapes through the SDK handler:

1. Modern discover/list/call with JSON and SSE `Accept`; legacy `initialize`.
2. The version-less `server/discover` shape seen live.
3. A `tools/call` parked > 20 minutes with keepalives, then resolved.
4. Stream-close cancellation aborts the parked call; late result is rejected.
5. Unknown CID → 404; wrong-harness tool → `isError:true` with current text.
6. Two conversations with different catalogs at once.

Reject or patch around the SDK if any real Microsoft request shape is refused or
keepalive/cancellation cannot be preserved.

## 5. Phases

| Phase | Work | Gate |
|---|---|---|
| 0 | Commit header logging, record §1 in `docs/hypotheses.md`; find the source of the version-less discover | mcp-bridge tests green |
| 1 | Add SDK v2 dependency; `mcp-sdk-handler.ts` behind `M365_MCP_SDK=1` reusing the bridge's catalog and parking | §4 offline gate |
| 2 | Enable on testuser10001 only; one-harness multi-turn probe (OMP, read/read/final over 3 user turns), sequential, budget checked | Same or better than current handler; record n |
| 3 | Make SDK default; delete hand-rolled wire code and the switches in §2 | Reliability plan rollout rules |
